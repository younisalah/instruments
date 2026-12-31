// HANDS - one page: camera + hand tracking (MediaPipe) + shapes that become instruments.
import { AudioEngine, noteName } from './audio.js';
import { PenFilter } from './track.js';
import { classifyStroke } from './shapes.js';

const $ = (id) => document.getElementById(id);
const video = $('cam');
const canvas = $('stage');
const ctx = canvas.getContext('2d');

const ui = {
  modeChip: $('modeChip'), modeText: $('modeText'),
  countNum: $('countNum'), fpsChip: $('fpsChip'),
  toast: $('toast'), intro: $('intro'), loader: $('loader'),
  loaderText: $('loaderText'), introNote: $('introNote'),
  demoBar: $('demoBar'),
};

const view = { w: 0, h: 0, dpr: 1 };
const audio = new AudioEngine();

const HAND_LINKS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

const GUITAR_NOTES = [52, 57, 62, 67, 71, 76]; // E3 A3 D4 G4 B4 E5
const WHITE_NOTES = [60, 62, 64, 65, 67, 69, 71, 72]; // C4..C5
const BLACK_NOTES = [61, 63, 66, 68, 70]; // C# D# F# G# A#

const S = {
  phase: 'intro',        // intro | loading | live | failed
  source: 'camera',      // camera | demo
  tracker: null,
  trackerError: null,
  videoReady: false,
  hand: null,            // {tip, fingers, landmarks}
  smoothTip: null,
  pen: new PenFilter(),
  lastVideoTime: -1,
  prevTip: null,
  mode: 0,               // 0 idle, 1 draw, 2 move, 3 delete
  strokeBlocked: false,  // after playing: no drawing until the finger leaves the instrument
  rawFingers: 0,
  candidate: 0,
  candidateSince: 0,
  stroke: [],
  strokeSince: 0,
  instruments: [],
  selected: null,
  dragLast: null,
  skeleton: 'auto',     // auto = hand outline while idle | on | off
  handIdx: -1,
  penSpeed: 0,
  penAt: 0,
  speedHist: [],
  contacts: [],
  sim: null,            // test hook: synthetic landmarks instead of the camera
  lastDetect: 0,
  demoFingers: 1,
  demoPos: null,
  demoPresent: false,
  fps: 0,
  lastFrame: 0,
  hudAt: 0,
  idSeq: 1,
};

// ---------------------------------------------------------------- helpers
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, t) { return a + (b - a) * t; }

function roundRect(c, x, y, w, h, r) {
  const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  c.quadraticCurveTo(x + w, y, x + w, y + rr);
  c.lineTo(x + w, y + h - rr);
  c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  c.lineTo(x + rr, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rr);
  c.lineTo(x, y + rr);
  c.quadraticCurveTo(x, y, x + rr, y);
  c.closePath();
}

function toast(msg, ms = 1700) {
  ui.toast.textContent = msg;
  ui.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => ui.toast.classList.remove('show'), ms);
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1;
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// ---------------------------------------------------------------- canvas
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const prev = { w: view.w, h: view.h };
  view.w = w; view.h = h; view.dpr = dpr;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  S.pen.setView(w, h);
  if (prev.w && prev.h && (prev.w !== w || prev.h !== h)) {
    const sx = w / prev.w, sy = h / prev.h;
    for (const inst of S.instruments) scaleInstrument(inst, sx, sy);
  }
}

function scaleInstrument(inst, sx, sy) {
  const s = Math.min(sx, sy);
  if (inst.type === 'piano') {
    inst.w *= sx; inst.h *= sy; inst.x *= sx; inst.y *= sy;
    layoutPiano(inst);
  } else if (inst.type === 'drum') {
    inst.cx *= sx; inst.cy *= sy; inst.r *= s;
  } else if (inst.type === 'guitar') {
    inst.a.x *= sx; inst.a.y *= sy; inst.b.x *= sx; inst.b.y *= sy;
  }
}

// ---------------------------------------------------------------- instruments
function layoutPiano(inst) {
  const gap = 4;
  const n = WHITE_NOTES.length;
  const kw = (inst.w - gap * (n - 1)) / n;
  inst.keys = [];
  for (let i = 0; i < n; i++) {
    inst.keys.push({
      x: inst.x + i * (kw + gap), y: inst.y, w: kw, h: inst.h,
      midi: WHITE_NOTES[i], black: false,
    });
  }
  const bw = kw * 0.62, bh = inst.h * 0.60;
  const spots = [1, 2, 4, 5, 6];
  spots.forEach((idx, k) => {
    const wx = inst.x + idx * (kw + gap);
    inst.keys.push({
      x: wx - bw / 2, y: inst.y, w: bw, h: bh,
      midi: BLACK_NOTES[k], black: true,
    });
  });
  inst.currentKey = null;
}

function addPiano(bbox) {
  const minW = Math.min(560, view.w * 0.72);
  const minH = 210;
  let w = clamp(Math.max(bbox.w, minW), 300, view.w * 0.92);
  let h = clamp(Math.max(bbox.h, minH), 150, view.h * 0.42);
  const cx = clamp(bbox.x + bbox.w / 2, w / 2 + 20, view.w - w / 2 - 20);
  const cy = clamp(bbox.y + bbox.h / 2, h / 2 + 90, view.h - h / 2 - 70);
  const inst = { id: S.idSeq++, type: 'piano', x: cx - w / 2, y: cy - h / 2, w, h, pressed: new Map(), born: performance.now() };
  layoutPiano(inst);
  S.instruments.push(inst);
  return inst;
}

function addDrum(center, radius) {
  const r = clamp(radius, 80, Math.min(view.w, view.h) * 0.30);
  const cx = clamp(center.x, r + 16, view.w - r - 16);
  const cy = clamp(center.y, r + 90, view.h - r - 60);
  const inst = { id: S.idSeq++, type: 'drum', cx, cy, r, hits: [], wasInside: false, born: performance.now() };
  S.instruments.push(inst);
  return inst;
}

function addGuitar(a, b) {
  // stretch the line across the screen along the swipe direction
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const span = Math.hypot(view.w, view.h);
  const A = { x: mid.x - ux * span, y: mid.y - uy * span };
  const B = { x: mid.x + ux * span, y: mid.y + uy * span };
  const idx = S.instruments.filter((i) => i.type === 'guitar').length % GUITAR_NOTES.length;
  const inst = { id: S.idSeq++, type: 'guitar', a: A, b: B, midi: GUITAR_NOTES[idx], vib: 0, plucked: 0, lastSide: null, born: performance.now() };
  S.instruments.push(inst);
  return inst;
}

function instrumentAt(p) {
  for (let i = S.instruments.length - 1; i >= 0; i--) {
    const inst = S.instruments[i];
    if (inst.type === 'piano') {
      if (p.x >= inst.x - 6 && p.x <= inst.x + inst.w + 6 && p.y >= inst.y - 6 && p.y <= inst.y + inst.h + 6) return inst;
    } else if (inst.type === 'drum') {
      if (Math.hypot(p.x - inst.cx, p.y - inst.cy) <= inst.r + 8) return inst;
    } else if (inst.type === 'guitar') {
      if (distToSegment(p, inst.a, inst.b) < 20) return inst;
    }
  }
  return null;
}

function nearestInstrument(p, maxD = 240) {
  let best = null, bestD = maxD;
  for (const inst of S.instruments) {
    let d = Infinity;
    if (inst.type === 'piano') {
      d = Math.hypot(p.x - (inst.x + inst.w / 2), p.y - (inst.y + inst.h / 2));
    } else if (inst.type === 'drum') {
      d = Math.hypot(p.x - inst.cx, p.y - inst.cy);
    } else {
      d = distToSegment(p, inst.a, inst.b);
    }
    if (d < bestD) { bestD = d; best = inst; }
  }
  return best;
}

const NAME = { piano: 'Piano', guitar: 'String', drum: 'Drum' };

// ---------------------------------------------------------------- shapes -> instruments
function createFromStroke(points) {
  const res = classifyStroke(points);
  if (!res) {
    toast('Shape not clear - draw a square, a circle or a line');
    return null;
  }
  let inst = null;
  if (res.type === 'square') {
    inst = addPiano(res.bbox);
    toast('Piano ready');
  } else if (res.type === 'circle') {
    inst = addDrum(res.center, res.meanR);
    toast('Drum ready');
  } else if (res.type === 'swipe') {
    inst = addGuitar(res.start, res.end);
    toast('String ready');
  }
  if (inst) inst.fromShape = res.type;
  updateHud(true);
  return inst;
}

// ---------------------------------------------------------------- hand reading
function fingerCount(lm) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const chains = [[5, 6, 8], [9, 10, 12], [13, 14, 16], [17, 18, 20]];
  let n = 0;
  for (const [mcp, pip, tip] of chains) {
    const straight = d(lm[tip], lm[0]) > d(lm[pip], lm[0]) * 1.06;
    const v1 = { x: lm[pip].x - lm[mcp].x, y: lm[pip].y - lm[mcp].y };
    const v2 = { x: lm[tip].x - lm[pip].x, y: lm[tip].y - lm[pip].y };
    const n1 = Math.hypot(v1.x, v1.y) || 1, n2 = Math.hypot(v2.x, v2.y) || 1;
    const cos = clamp((v1.x * v2.x + v1.y * v2.y) / (n1 * n2), -1, 1);
    const ang = (Math.acos(cos) * 180) / Math.PI;
    if (straight && ang < 62) n++;
  }
  return n;
}

function mapPoint(lm) {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const scale = Math.max(view.w / vw, view.h / vh);
  const dw = vw * scale, dh = vh * scale;
  const ox = (view.w - dw) / 2, oy = (view.h - dh) / 2;
  return { x: view.w - (ox + lm.x * dw), y: oy + lm.y * dh };
}

function readCameraHand(now) {
  if (!S.tracker || !S.videoReady || video.readyState < 2) return null;
  if (video.currentTime === S.lastVideoTime) return S.hand;  // only work on a new frame
  S.lastVideoTime = video.currentTime;
  let res;
  try {
    res = S.tracker.detectForVideo(video, now);
    S.detectErrors = 0;
  } catch (e) {
    S.detectErrors = (S.detectErrors || 0) + 1;
    if (S.detectErrors === 45) {
      S.lastError = String(e && e.message || e);
      toast('Hand tracking stalled - reload the page', 3000);
    }
    return S.hand;
  }
  if (!res || !res.landmarks || !res.landmarks.length) { S.handIdx = -1; return null; }
  // hand area (closest to the camera = biggest)
  const areas = res.landmarks.map((lm) => {
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const p of lm) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return (maxX - minX) * (maxY - minY);
  });
  const biggest = areas.indexOf(Math.max(...areas));
  // stay on the same hand so the pen does not hop between hands mid-stroke
  let best = biggest;
  if (S.handIdx >= 0 && S.handIdx < res.landmarks.length && areas[S.handIdx] > areas[biggest] * 0.65) {
    best = S.handIdx;
  }
  S.handIdx = best;
  const lm = res.landmarks[best];
  // one finger is the pen: the index fingertip (8)
  return { landmarks: lm, fingers: fingerCount(lm), tip: mapPoint(lm[8]) };
}

function readDemoHand() {
  if (!S.demoPresent || !S.demoPos) return null;
  return { landmarks: null, fingers: S.demoFingers, tip: { x: S.demoPos.x, y: S.demoPos.y } };
}

// ---------------------------------------------------------------- modes
function setMode(next, now) {
  if (next > 3) next = 0; // four fingers or more = no mode
  const prev = S.mode;
  if (prev === next) return;
  S.mode = next;

  if (prev === 1) finalizeStroke(now);
  if (next === 1) { S.stroke = []; S.strokeSince = now; }
  if (next === 2) startMove(now);
  if (next === 3) doDelete(now);
  if (next !== 2) { S.selected = null; S.dragLast = null; }

  updateHud(true);
}

function startMove(now) {
  const p = S.smoothTip;
  if (!p) return;
  const target = instrumentAt(p) || nearestInstrument(p, 260) || S.instruments[S.instruments.length - 1];
  S.selected = target || null;
  S.dragLast = p ? { ...p } : null;
  if (target) toast('Moving ' + NAME[target.type], 1200);
}

function doDelete(now) {
  const p = S.smoothTip;
  if (!p) return;
  const target = instrumentAt(p) || nearestInstrument(p, 260) || S.instruments[S.instruments.length - 1];
  if (!target) { toast('Nothing to erase'); return; }
  S.instruments = S.instruments.filter((i) => i !== target);
  toast('Erased ' + NAME[target.type]);
  updateHud(true);
}

function finalizeStroke(now) {
  const pts = S.stroke;
  S.stroke = [];
  if (!pts || pts.length < 6) return;
  createFromStroke(pts);
}

function moveSelected(p) {
  const inst = S.selected;
  if (!inst || !S.dragLast) { S.dragLast = p ? { ...p } : null; return; }
  const dx = p.x - S.dragLast.x;
  const dy = p.y - S.dragLast.y;
  S.dragLast = { ...p };
  if (inst.type === 'piano') {
    inst.x = clamp(inst.x + dx, -inst.w * 0.35, view.w - inst.w * 0.65);
    inst.y = clamp(inst.y + dy, 60, view.h - inst.h * 0.5);
    layoutPiano(inst);
  } else if (inst.type === 'drum') {
    inst.cx = clamp(inst.cx + dx, inst.r * 0.4, view.w - inst.r * 0.4);
    inst.cy = clamp(inst.cy + dy, 70, view.h - inst.r * 0.4);
  } else if (inst.type === 'guitar') {
    inst.a.x += dx; inst.a.y += dy;
    inst.b.x += dx; inst.b.y += dy;
  }
}

// ---------------------------------------------------------------- playing
function pianoKeyAt(inst, p) {
  let hit = null;
  for (const k of inst.keys) {
    if (k.black && p.x >= k.x && p.x <= k.x + k.w && p.y >= k.y && p.y <= k.y + k.h) hit = k;
  }
  if (hit) return hit;
  for (const k of inst.keys) {
    if (!k.black && p.x >= k.x && p.x <= k.x + k.w && p.y >= k.y && p.y <= k.y + k.h) return k;
  }
  return null;
}

// ---------------------------------------------------------------- playing by touch
// Touch strength: a camera cannot feel pressure, so it comes from finger speed.
// fast = hard hit (louder, brighter), slow = soft hit.
function velFromSpeed(speed) {
  const v = 0.26 + 0.74 * clamp((speed - 220) / 2400, 0, 1);
  return Math.round(v * 100) / 100;
}

function peakSpeed(now, window = 150) {
  while (S.speedHist.length && now - S.speedHist[0].t > window) S.speedHist.shift();
  let m = 0;
  for (const h of S.speedHist) if (h.v > m) m = h.v;
  return m;
}

function addContact(p, kind, vel) {
  S.contacts.push({ x: p.x, y: p.y, t: performance.now(), kind, vel });
  if (S.contacts.length > 40) S.contacts.shift();
  // touching an instrument is playing, not drawing: drop the current stroke
  S.stroke = [];
  S.strokeBlocked = true;
}

// a tap: the finger rests for a moment, then moves again
function isTap(inst, now, stillSpeed = 210, moveSpeed = 900) {
  if (S.penSpeed < stillSpeed) {
    if (!inst.stillAt) inst.stillAt = now;
    return false;
  }
  const tapped = !!inst.stillAt && now - inst.stillAt > 90;
  inst.stillAt = 0;
  return tapped && now - (inst.lastHitAt || 0) > 150 && S.penSpeed > moveSpeed;
}

function touchPiano(inst, p, now, vel) {
  const key = pianoKeyAt(inst, p);
  if (!key) { inst.activeMidi = null; return; }
  const strike = () => {
    inst.activeMidi = key.midi;
    inst.lastHitAt = now;
    inst.pressed.set(key.midi, { t: now, v: vel });
    S.lastSound = { type: 'piano', midi: key.midi, vel, t: now };
    audio.playPiano(key.midi, vel);
    addContact(p, 'piano', vel);
  };
  if (key.midi !== inst.activeMidi) { strike(); return; }
  // same key: strike again if the finger rested and then struck
  if (now - (inst.lastHitAt || 0) > 240 && isTap(inst, now)) strike();
}

function touchDrum(inst, p, now, vel) {
  const d = Math.hypot(p.x - inst.cx, p.y - inst.cy);
  const inside = d <= inst.r;
  if (!inside) { inst.wasInside = false; return; }
  // centre of the drum is one sound, the edge is another
  const zone = d > inst.r * 0.6 ? 'edge' : 'center';
  const first = !inst.wasInside;
  const changed = inst.zone !== zone;
  const bounce = now - (inst.lastHitAt || 0) > 170 && (isTap(inst, now) || S.penSpeed > 1600);
  if (first || changed || bounce) {
    inst.lastHitAt = now;
    inst.hits.push({ t: now, edge: zone === 'edge', v: vel });
    S.lastSound = { type: 'drum', zone, vel, t: now };
    audio.playDrum(zone === 'edge' ? 'tak' : 'doum', vel);
    addContact(p, 'drum', vel);
  }
  inst.wasInside = true;
  inst.zone = zone;
}

function touchGuitar(inst, prev, p, now, vel) {
  if (!prev) return;
  const a = inst.a, b = inst.b;
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1;
  const len = Math.sqrt(len2);
  const nx = -dy / len, ny = dx / len;
  const dPrev = (prev.x - a.x) * nx + (prev.y - a.y) * ny;
  const dNow = (p.x - a.x) * nx + (p.y - a.y) * ny;
  // the finger must cross the string, not jump onto it from far away
  if (Math.abs(dPrev) > 70) return;
  if (!((dPrev > 0 && dNow <= 0) || (dPrev < 0 && dNow >= 0))) return;
  const travel = Math.abs(dNow - dPrev);
  if (travel < 1.2) return;
  // where the string was struck: 0 = near the end (brighter), 1 = middle (warmer)
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1);
  const tone = Math.abs(t - 0.5) * 2;   // 1 = near the end (brighter), 0 = middle (warmer)
  inst.vib = now;
  inst.plucked = now;
  inst.pluckAt = t;
  inst.lastHitAt = now;
  S.lastSound = { type: 'guitar', midi: inst.midi, vel, tone, t: now };
  audio.playGuitar(inst.midi, vel, tone);
  addContact(p, 'guitar', vel);
}

function touchFrame(p, prev, now) {
  const vel = velFromSpeed(peakSpeed(now));
  for (const inst of S.instruments) {
    if (inst.type === 'piano') touchPiano(inst, p, now, vel);
    else if (inst.type === 'drum') touchDrum(inst, p, now, vel);
    else if (inst.type === 'guitar') touchGuitar(inst, prev, p, now, vel);
  }
}

// ---------------------------------------------------------------- update
function update(now) {
  // hand
  let hand = null;
  if (S.sim && S.sim.landmarks) {
    const lm = S.sim.landmarks;
    hand = { landmarks: lm, fingers: fingerCount(lm), tip: mapPoint(lm[8]) };
  } else if (S.source === 'demo') hand = readDemoHand();
  else hand = readCameraHand(now);

  S.hand = hand;
  const dt = clamp(now - (S.penAt || now - 16), 1, 120);
  if (hand) {
    S.smoothTip = { ...S.pen.push(hand.tip, now) };
    S.rawFingers = hand.fingers;
  } else {
    S.smoothTip = null;
    S.pen.reset();
    S.rawFingers = 0;
    S.speedHist.length = 0;
    S.penSpeed = 0;
  }

  // debounce the mode so it does not flicker
  if (S.rawFingers !== S.candidate) {
    S.candidate = S.rawFingers;
    S.candidateSince = now;
  }
  if (now - S.candidateSince > 110 && S.mode !== S.candidate) setMode(S.candidate, now);

  const p = S.smoothTip;

  // finger speed (px/s) - this is what sets how hard a hit sounds
  if (p && S.prevTip) {
    const inst = Math.hypot(p.x - S.prevTip.x, p.y - S.prevTip.y) / (dt / 1000);
    S.penSpeed = S.penSpeed * 0.55 + inst * 0.45;
    S.speedHist.push({ t: now, v: inst });
  }
  S.penAt = now;

  if (S.mode === 1 && p) {
    const overInstrument = instrumentAt(p) !== null;
    if (!overInstrument) S.strokeBlocked = false;
    touchFrame(p, S.prevTip, now);
    if (!overInstrument && !S.strokeBlocked) {
      const last = S.stroke[S.stroke.length - 1];
      const jump = last ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
      if (last && jump > Math.max(150, view.w * 0.16)) {
        // a big jump = the hand was lost and came back, or another hand: close the stroke
        finalizeStroke(now);
        S.stroke = [{ x: p.x, y: p.y, t: now }];
      } else if (!last || jump > 3) {
        S.stroke.push({ x: p.x, y: p.y, t: now });
      }
      if (S.stroke.length > 4000) S.stroke.shift();
    }
  } else if (S.mode === 2 && p) {
    moveSelected(p);
  }

  if (p) S.prevTip = { ...p };
  else S.prevTip = null;
}

// ---------------------------------------------------------------- draw
function drawBackground(now) {
  ctx.clearRect(0, 0, view.w, view.h);
  if (S.source === 'demo') {
    const g = ctx.createRadialGradient(view.w * 0.5, view.h * 0.45, 40, view.w * 0.5, view.h * 0.45, Math.max(view.w, view.h) * 0.75);
    g.addColorStop(0, '#2b2b2b');
    g.addColorStop(1, '#121212');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, view.w, view.h);
  }
}

function drawPiano(inst, now) {
  const { x, y, w, h } = inst;
  // frame
  ctx.save();
  ctx.shadowColor = 'rgba(250,250,250,.35)';
  ctx.shadowBlur = 26;
  ctx.fillStyle = 'rgba(33,33,33,.6)';
  roundRect(ctx, x - 12, y - 12, w + 24, h + 24, 16);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = 'rgba(250,250,250,.26)';
  ctx.lineWidth = 1.5;
  roundRect(ctx, x - 12, y - 12, w + 24, h + 24, 16);
  ctx.stroke();

  for (const k of inst.keys) {
    if (k.black) continue;
    const pr = inst.pressed.get(k.midi);
    const pressedAt = pr ? pr.t : 0;
    const hitVel = pr ? pr.v : 1;
    const lit = now - pressedAt < 300 ? (1 - (now - pressedAt) / 300) * (0.55 + 0.45 * hitVel) : 0;
    const g = ctx.createLinearGradient(0, k.y, 0, k.y + k.h);
    if (lit > 0) {
      g.addColorStop(0, `rgba(250,250,250,${0.85 + 0.15 * lit})`);
      g.addColorStop(1, `rgba(250,250,250,${0.45 + 0.4 * lit})`);
    } else {
      g.addColorStop(0, '#FAFAFA');
      g.addColorStop(1, '#E0E0E0');
    }
    ctx.save();
    if (lit > 0) { ctx.shadowColor = 'rgba(250,250,250,.9)'; ctx.shadowBlur = 30 * lit; }
    ctx.fillStyle = g;
    roundRect(ctx, k.x, k.y, k.w, k.h, 6);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(33,33,33,.6)';
    ctx.lineWidth = 1.4;
    roundRect(ctx, k.x, k.y, k.w, k.h, 6);
    ctx.stroke();

    ctx.fillStyle = lit > 0 ? 'rgba(33,33,33,.92)' : 'rgba(97,97,97,.9)';
    ctx.font = '400 10px "Merriweather",Georgia,serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(noteName(k.midi), k.x + k.w / 2, k.y + k.h - 9);
  }

  for (const k of inst.keys) {
    if (!k.black) continue;
    const pr = inst.pressed.get(k.midi);
    const pressedAt = pr ? pr.t : 0;
    const hitVel = pr ? pr.v : 1;
    const lit = now - pressedAt < 300 ? (1 - (now - pressedAt) / 300) * (0.55 + 0.45 * hitVel) : 0;
    const g = ctx.createLinearGradient(0, k.y, 0, k.y + k.h);
    g.addColorStop(0, lit > 0 ? 'rgba(255,120,220,1)' : '#212121');
    g.addColorStop(1, lit > 0 ? 'rgba(189,189,189,.8)' : '#0d0d0d');
    ctx.save();
    if (lit > 0) { ctx.shadowColor = 'rgba(189,189,189,.95)'; ctx.shadowBlur = 28 * lit; }
    ctx.fillStyle = g;
    roundRect(ctx, k.x, k.y, k.w, k.h, 5);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(250,250,250,.18)';
    ctx.lineWidth = 1;
    roundRect(ctx, k.x, k.y, k.w, k.h, 5);
    ctx.stroke();
  }
}

function drawGuitar(inst, now) {
  const age = now - inst.vib;
  const amp = inst.vib ? Math.max(0, 7 * Math.exp(-age / 260)) : 0;
  const phase = Math.sin(age / 13);
  const { a, b } = inst;
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len;
  const off = amp * phase;

  const drawLine = (width, color, blur) => {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = blur;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    const seg = 26;
    for (let i = 0; i <= seg; i++) {
      const t = i / seg;
      const wobble = Math.sin(t * Math.PI) * off;
      const px = a.x + dx * t + nx * wobble;
      const py = a.y + dy * t + ny * wobble;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  };
  drawLine(6, 'rgba(0,0,0,.45)', 10);
  drawLine(10, 'rgba(224,224,224,.12)', 30);
  drawLine(3.4, 'rgba(224,224,224,.85)', 18);
  drawLine(1.4, 'rgba(250,250,250,.98)', 8);

  // the pluck point on the string
  if (inst.pluckAt != null && now - (inst.plucked || 0) < 320) {
    const k = 1 - (now - inst.plucked) / 320;
    const px = a.x + dx * inst.pluckAt;
    const py = a.y + dy * inst.pluckAt;
    ctx.save();
    ctx.fillStyle = `rgba(250,250,250,${0.75 * k})`;
    ctx.shadowColor = 'rgba(250,250,250,.85)';
    ctx.shadowBlur = 20 * k;
    ctx.beginPath();
    ctx.arc(px, py, 4 + 7 * k, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // note name next to the string
  const midX = (a.x + b.x) / 2 + nx * -34;
  const midY = (a.y + b.y) / 2 + ny * -34;
  ctx.save();
  ctx.font = '400 10px "Merriweather",Georgia,serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(224,224,224,.85)';
  ctx.fillText(noteName(inst.midi), midX, midY);
  ctx.restore();
}

function drawDrum(inst, now) {
  const { cx, cy, r } = inst;
  inst.hits = inst.hits.filter((h) => now - h.t < 700);

  const g = ctx.createRadialGradient(cx, cy - r * 0.2, r * 0.1, cx, cy, r);
  g.addColorStop(0, 'rgba(66,66,66,.88)');
  g.addColorStop(0.55, 'rgba(45,45,45,.88)');
  g.addColorStop(1, 'rgba(20,20,20,.9)');
  ctx.save();
  ctx.shadowColor = 'rgba(255,140,60,.45)';
  ctx.shadowBlur = 30;
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(224,224,224,.6)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(158,158,158,.22)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.3, 0, Math.PI * 2);
  ctx.stroke();

  for (const hit of inst.hits) {
    const age = (now - hit.t) / 700;
    const hv = hit.v == null ? 1 : hit.v;
    const a = (hit.edge ? 0.7 : 0.75) * (1 - age) * (0.45 + 0.55 * hv);
    ctx.strokeStyle = hit.edge ? `rgba(224,224,224,${a})` : `rgba(158,158,158,${a})`;
    ctx.lineWidth = 3 * (1 - age) * (0.5 + 0.7 * hv) + 0.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r * (0.35 + age * 0.75), 0, Math.PI * 2);
    ctx.stroke();
  }
}

function drawStroke() {
  const pts = S.stroke;
  if (!pts || pts.length < 2) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(250,250,250,.85)';
  ctx.shadowBlur = 18;
  ctx.strokeStyle = 'rgba(250,250,250,.95)';
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.stroke();
  ctx.restore();

  const s = pts[0], e = pts[pts.length - 1];
  ctx.fillStyle = 'rgba(250,250,250,.9)';
  ctx.beginPath();
  ctx.arc(s.x, s.y, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(189,189,189,.85)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(e.x, e.y, 7, 0, Math.PI * 2);
  ctx.stroke();
}

function drawSelection(now) {
  const inst = S.selected;
  if (!inst) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(224,224,224,.9)';
  ctx.lineWidth = 2;
  ctx.setLineDash([8, 7]);
  ctx.lineDashOffset = -(now / 40) % 15;
  if (inst.type === 'piano') roundRect(ctx, inst.x - 18, inst.y - 18, inst.w + 36, inst.h + 36, 18);
  else if (inst.type === 'drum') ctx.arc(inst.cx, inst.cy, inst.r + 14, 0, Math.PI * 2);
  else {
    const dx = inst.b.x - inst.a.x, dy = inst.b.y - inst.a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * 16, ny = (dx / len) * 16;
    ctx.beginPath();
    ctx.moveTo(inst.a.x + nx, inst.a.y + ny);
    ctx.lineTo(inst.b.x + nx, inst.b.y + ny);
    ctx.moveTo(inst.a.x - nx, inst.a.y - ny);
    ctx.lineTo(inst.b.x - nx, inst.b.y - ny);
  }
  ctx.stroke();
  ctx.restore();
}

function drawHand(now) {
  const hand = S.hand;
  const p = S.smoothTip;
  if (!p) return;
  // the outline shows only while idle (or with h) - only the pen draws
  const showSkeleton = S.skeleton === 'on' || (S.skeleton === 'auto' && S.mode === 0);
  if (showSkeleton && hand && hand.landmarks) {
    const pts = hand.landmarks.map(mapPoint);
    ctx.save();
    ctx.lineCap = 'round';
    // dark under-stroke so the outline reads over a bright video
    ctx.strokeStyle = 'rgba(4,8,16,.45)';
    ctx.lineWidth = 5;
    for (const [i, j] of HAND_LINKS) {
      ctx.beginPath();
      ctx.moveTo(pts[i].x, pts[i].y);
      ctx.lineTo(pts[j].x, pts[j].y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(250,250,250,.55)';
    ctx.lineWidth = 2;
    for (const [i, j] of HAND_LINKS) {
      ctx.beginPath();
      ctx.moveTo(pts[i].x, pts[i].y);
      ctx.lineTo(pts[j].x, pts[j].y);
      ctx.stroke();
    }
    for (const q of pts) {
      ctx.beginPath();
      ctx.arc(q.x, q.y, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(33,33,33,.6)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(q.x, q.y, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(250,250,250,.92)';
      ctx.fill();
    }
    ctx.restore();
  }
  const color = S.mode === 2 ? '255,180,78' : S.mode === 3 ? '255,91,209' : '78,240,255';
  const hot = clamp((S.penSpeed - 400) / 2200, 0, 1);
  ctx.save();
  ctx.shadowColor = `rgba(${color},.9)`;
  ctx.shadowBlur = 18;
  ctx.strokeStyle = `rgba(${color},${0.55 + 0.4 * hot})`;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(p.x, p.y, 11 + Math.sin(now / 220) * 1.4, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = `rgba(${color},.98)`;
  ctx.beginPath();
  ctx.arc(p.x, p.y, 3.4 + hot * 1.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawContacts(now) {
  S.contacts = S.contacts.filter((c) => now - c.t < 460);
  for (const c of S.contacts) {
    const k = 1 - (now - c.t) / 460;
    const rad = 9 + (1 - k) * (22 + 26 * (c.vel || 0.5));
    ctx.save();
    ctx.strokeStyle = `rgba(255,255,255,${0.55 * k})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(c.x, c.y, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

function draw(now) {
  drawBackground(now);
  for (const inst of S.instruments) {
    if (inst.type === 'piano') drawPiano(inst, now);
    else if (inst.type === 'guitar') drawGuitar(inst, now);
    else if (inst.type === 'drum') drawDrum(inst, now);
  }
  drawSelection(now);
  if (S.mode === 1) drawStroke();
  drawContacts(now);
  drawHand(now);
}

// ---------------------------------------------------------------- HUD
const MODE_TEXT = {
  0: 'Waiting for hand',
  1: 'Draw - square / circle / line',
  2: 'Moving',
  3: 'Erase',
};
const MODE_CLASS = { 0: '', 1: 'draw', 2: 'move', 3: 'del' };

function updateHud(force) {
  const now = performance.now();
  if (!force && now - S.hudAt < 120) return;
  S.hudAt = now;
  ui.modeText.textContent = MODE_TEXT[S.mode] || MODE_TEXT[0];
  ui.modeChip.className = 'chip ' + (MODE_CLASS[S.mode] || '');
  ui.countNum.textContent = String(S.instruments.length);
  ui.fpsChip.textContent = S.fps ? Math.round(S.fps) + ' fps' : '—';
}

// ---------------------------------------------------------------- loop
function frame(now) {
  requestAnimationFrame(frame);
  const dt = S.lastFrame ? now - S.lastFrame : 16;
  S.lastFrame = now;
  if (dt > 0 && dt < 500) S.fps = S.fps ? S.fps * 0.92 + (1000 / dt) * 0.08 : 1000 / dt;

  if (S.phase === 'live') {
    update(now);
    draw(now);
    updateHud(false);
  }
}

// ---------------------------------------------------------------- start
async function startAudio() {
  try { await audio.start(); } catch (e) { console.warn('audio', e); }
}

let starting = false;
async function startCamera() {
  if (starting || S.phase === 'live') return;
  starting = true;
  S.source = 'camera';
  S.phase = 'loading';
  ui.intro.classList.add('hidden');
  ui.loader.classList.remove('hidden');
  ui.loaderText.textContent = 'Loading';
  await startAudio();

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    S.videoReady = true;
  } catch (e) {
    S.lastError = String(e && e.message || e);
    showError('Cannot open the camera. Allow it when the browser asks, and open the page over https or from localhost.');
    return;
  }

  // the library needs WebGL - check first
  const probe = document.createElement('canvas');
  const gl = probe.getContext('webgl2') || probe.getContext('webgl');
  if (!gl) {
    showError('This browser has no WebGL. Open the page in Chrome or Edge and turn hardware acceleration on.');
    return;
  }

  ui.loaderText.textContent = 'Loading';
  try {
    const mod = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/vision_bundle.mjs');
    const fileset = await mod.FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm');
    const opts = {
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    };
    const modelPath = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
    try {
      S.tracker = await mod.HandLandmarker.createFromOptions(fileset, {
        ...opts, baseOptions: { modelAssetPath: modelPath, delegate: 'GPU' },
      });
    } catch (e) {
      S.tracker = await mod.HandLandmarker.createFromOptions(fileset, {
        ...opts, baseOptions: { modelAssetPath: modelPath, delegate: 'CPU' },
      });
    }
  } catch (e) {
    console.error(e);
    S.lastError = String(e && e.message || e);
    showError('The hand-tracking library did not load. Check the connection and reload. If the network blocks it, try another one.');
    return;
  }

  starting = false;
  ui.loader.classList.add('hidden');
  S.phase = 'live';
  toast('Raise one finger and draw a square, a circle or a line', 2600);
}

function showError(msg) {
  starting = false;
  S.phase = 'failed';
  ui.loader.classList.add('hidden');
  ui.intro.classList.remove('hidden');
  ui.introNote.textContent = msg;
  ui.introNote.style.color = '#ff9db8';
}

function startDemo() {
  S.source = 'demo';
  S.phase = 'live';
  ui.intro.classList.add('hidden');
  ui.loader.classList.add('hidden');
  ui.demoBar.classList.remove('hidden');
  video.classList.add('hidden');
  startAudio();
  toast('Mouse mode: move to point', 2400);
}


// ---------------------------------------------------------------- events
$('btnStart').addEventListener('click', startCamera);
$('btnDemo').addEventListener('click', startDemo);

canvas.addEventListener('pointermove', (e) => {
  if (S.source !== 'demo') return;
  const r = canvas.getBoundingClientRect();
  S.demoPos = { x: e.clientX - r.left, y: e.clientY - r.top };
  S.demoPresent = true;
});
canvas.addEventListener('pointerleave', () => {
  if (S.source !== 'demo') return;
  S.demoPresent = false;
});

window.addEventListener('keydown', (e) => {
  if (S.source === 'demo') {
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      S.demoFingers = Number(e.key);
      toast('Fingers: ' + e.key, 900);
    }
    if (e.key === 'Escape') {
      S.demoBar.classList.add('hidden');
      S.phase = 'intro';
      ui.intro.classList.remove('hidden');
      video.classList.remove('hidden');
    }
  }
  if (e.key === 'h' || e.key === 'H') {
    S.skeleton = S.skeleton === 'auto' ? 'on' : S.skeleton === 'on' ? 'off' : 'auto';
    toast(S.skeleton === 'auto' ? 'Outline: idle only' : S.skeleton === 'on' ? 'Outline: always' : 'Outline: off', 1100);
  }
  if (e.key === 'd' || e.key === 'D') {
    const on = document.body.classList.toggle('dim');
    toast(on ? 'Background dimmed' : 'Background normal', 1100);
  }
});

for (const b of document.querySelectorAll('#demoBar [data-shape]')) {
  b.addEventListener('click', () => {
    const type = b.dataset.shape;
    const cx = view.w / 2, cy = view.h / 2;
    const offset = (S.instruments.length % 3) * 40;
    synthShape(type, cx - 120 + offset, cy - 60 + offset);
  });
}

function synthShape(type, cx, cy) {
  const pts = [];
  const push = (x, y) => pts.push({ x, y, t: performance.now() });
  if (type === 'square') {
    const s = 230;
    const c = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]];
    for (let i = 0; i < c.length - 1; i++) {
      for (let k = 0; k < 30; k++) {
        const t = k / 30;
        push(cx + (c[i][0] + (c[i + 1][0] - c[i][0]) * t) * s / 2, cy + (c[i][1] + (c[i + 1][1] - c[i][1]) * t) * s / 2);
      }
    }
    push(cx - s / 2, cy - s / 2);
  } else if (type === 'circle') {
    const r = 130;
    for (let i = 0; i <= 120; i++) {
      const a = (i / 120) * Math.PI * 2;
      push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
  } else {
    for (let i = 0; i <= 60; i++) push(cx - 260 + i * 9, cy + i * 0.6);
  }
  return createFromStroke(pts);
}

// ---------------------------------------------------------------- boot
const QS = new URLSearchParams(location.search);
if (QS.has('paused')) S.paused = true;
window.addEventListener('resize', resize);
resize();
requestAnimationFrame(frame);

if (QS.get('autostart') === 'demo') startDemo();
else if (QS.has('autostart')) startCamera();

// test surface (works in mouse mode or from the console)
window.__stage = {
  get ready() { return S.phase === 'live'; },
  get source() { return S.source; },
  state() {
    return {
      phase: S.phase,
      lastError: S.lastError || null,
      source: S.source,
      mode: S.mode,
      fingers: S.rawFingers,
      count: S.instruments.length,
      instruments: S.instruments.map((i) => ({
        type: i.type,
        ...(i.type === 'piano' ? { x: Math.round(i.x), y: Math.round(i.y), w: Math.round(i.w), h: Math.round(i.h), keys: i.keys.length } : {}),
        ...(i.type === 'drum' ? { cx: Math.round(i.cx), cy: Math.round(i.cy), r: Math.round(i.r) } : {}),
        ...(i.type === 'guitar' ? { midi: i.midi, note: noteName(i.midi) } : {}),
      })),
      stroke: S.stroke.length,
      hand: S.hand ? { fingers: S.hand.fingers, tip: S.hand.tip } : null,
      audio: audio.ctx ? audio.ctx.state : 'none',
    };
  },
  startDemo,
  shape(type, cx, cy) {
    if (S.phase !== 'live') startDemo();
    return synthShape(type, cx ?? view.w / 2, cy ?? view.h / 2);
  },
  setHand(x, y, fingers = 1) {
    if (S.phase !== 'live') startDemo();
    S.source = 'demo';
    video.classList.add('hidden');
    S.demoPos = { x, y };
    S.demoFingers = fingers;
    S.demoPresent = true;
  },
  moveHand(x, y) { S.demoPos = { x, y }; S.demoPresent = true; },
  clearHand() { S.demoPresent = false; },
  tapPiano(index = 0) {
    const p = S.instruments.filter((i) => i.type === 'piano')[index];
    if (!p) return false;
    const k = p.keys.find((kk) => !kk.black);
    audio.playPiano(k.midi, 1);
    p.pressed.set(k.midi, performance.now());
    return k.midi;
  },
  hitDrum(index = 0, edge = false) {
    const d = S.instruments.filter((i) => i.type === 'drum')[index];
    if (!d) return false;
    d.hits.push({ t: performance.now(), edge });
    audio.playDrum(edge ? 'tak' : 'doum', 1);
    return true;
  },
  pluckGuitar(index = 0) {
    const g = S.instruments.filter((i) => i.type === 'guitar')[index];
    if (!g) return false;
    g.vib = performance.now();
    audio.playGuitar(g.midi, 1);
    return g.midi;
  },
  offlineAudio() { return audio.offlineCheck(); },
  pause(v = true) { S.paused = !!v; return S.paused; },
  setDim(v = true) { document.body.classList.toggle('dim', !!v); return !!v; },
  detect() {
    if (!S.tracker) return { ok: false, reason: 'no tracker' };
    try {
      const r = S.tracker.detectForVideo(video, performance.now());
      return {
        ok: true,
        hands: (r.landmarks || []).length,
        fingers: (r.landmarks || []).map((lm) => fingerCount(lm)),
        tip: r.landmarks && r.landmarks[0] ? mapPoint(r.landmarks[0][8]) : null,
        video: { w: video.videoWidth, h: video.videoHeight, ready: video.readyState, t: video.currentTime },
      };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) };
    }
  },
  peak() { return audio.peak(); },
  speed() { return Math.round(S.penSpeed); },
  lastSound() { return S.lastSound || null; },
  drumHits(index = 0) {
    const d = S.instruments.filter((i) => i.type === 'drum')[index];
    return d ? d.hits.map((h) => ({ edge: h.edge, v: h.v })) : [];
  },
  strokePoints() { return S.stroke.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })); },
  contacts() { return S.contacts.length; },
  simLandmarks(lm) {
    if (S.phase !== 'live') startDemo();
    S.sim = lm ? { landmarks: lm } : null;
    return !!S.sim;
  },
  simClear() { S.sim = null; },
  fingerCount(lm) { return fingerCount(lm); },
  viewSize() { return { w: view.w, h: view.h }; },
  keyInfo(index = 0, which = 'white') {
    const p = S.instruments.filter((i) => i.type === 'piano')[index];
    if (!p) return null;
    const keys = p.keys.filter((k) => (which === 'black' ? k.black : !k.black));
    return keys.map((k) => ({ midi: k.midi, x: k.x + k.w / 2, y: k.y + k.h * 0.72, w: k.w, h: k.h }));
  },
  drumInfo(index = 0) {
    const d = S.instruments.filter((i) => i.type === 'drum')[index];
    return d ? { cx: d.cx, cy: d.cy, r: d.r } : null;
  },
  guitarInfo(index = 0) {
    const g = S.instruments.filter((i) => i.type === 'guitar')[index];
    if (!g) return null;
    const dx = g.b.x - g.a.x, dy = g.b.y - g.a.y;
    const len = Math.hypot(dx, dy) || 1;
    return { a: g.a, b: g.b, nx: -dy / len, ny: dx / len, midi: g.midi, mid: { x: (g.a.x + g.b.x) / 2, y: (g.a.y + g.b.y) / 2 } };
  },
  pressed(index = 0) {
    const p = S.instruments.filter((i) => i.type === 'piano')[index];
    if (!p) return [];
    return [...p.pressed.entries()].map(([midi, o]) => ({ midi, v: o.v, t: Math.round(o.t) }));
  },
  clear() { S.instruments = []; S.stroke = []; updateHud(true); },
};
