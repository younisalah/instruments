// HANDS - one page: camera + hand tracking (MediaPipe) + shapes that become instruments.
import { AudioEngine, noteName } from './audio.js?v=11';
import { PenFilter } from './track.js?v=11';
import { classifyStroke, simplifyPath } from './shapes.js?v=11';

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
  pressChip: $('pressChip'), pressNum: $('pressNum'),
  recBtn: $('btnRec'), btnLoop: $('btnLoop'), recTime: $('recTime'),
  infoBtn: $('btnInfo'), infoPanel: $('infoPanel'),
  scope: $('scope'), corner: $('corner'),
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

// Everything is on the pentatonic scale (C D E G A): any key, any string, any
// hit lands on a note that sounds right, so nothing can sound wrong.
const GUITAR_NOTES = [48, 50, 52, 55, 57, 60]; // C3 D3 E3 G3 A3 C4
const WHITE_NOTES = [60, 62, 64, 67, 69, 72, 74, 76, 79, 81]; // C4 D4 E4 G4 A4 C5 D5 E5 G5 A5
const BLACK_NOTES = [];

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
  bend: 0,               // index finger bend, 0 = straight, 1 = fully curled
  bendSmooth: 0,
  demoBend: 0,           // mouse mode has no joints: pointer down = pressing
  dots: [],              // deliberate dots: made by bending the finger while drawing
  guide: null,           // the faint shape to follow the first time
  phrase: null,          // the demo phrase, note by note
  audioData: null,       // live analyser reading (rms, peak, spectrum)
  level: 0,              // 0..1 loudness, smoothed, drives the scope and the disc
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
    inst.inradius *= s;
    for (const q of inst.tri) { q.x *= sx; q.y *= sy; }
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
  if (!BLACK_NOTES.length) { inst.currentKey = null; return; }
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

// the drum is the triangle the hand drew: three straight sides, nothing round
function pointInTriangle(p, tri) {
  if (!tri) return false;
  const [a, b, c] = tri;
  const s = (a.y - c.y) * (p.x - c.x) + (c.x - a.x) * (p.y - c.y);
  const t = (c.y - b.y) * (p.x - c.x) + (b.x - c.x) * (p.y - c.y);
  if ((s < 0) !== (t < 0) && s !== 0 && t !== 0) return false;
  const d = (b.y - a.y) * (p.x - a.x) + (a.x - b.x) * (p.y - a.y);
  return d === 0 || (d < 0) === (s + t <= 0);
}

function distToTriEdges(p, tri) {
  if (!tri) return Infinity;
  let m = Infinity;
  for (let i = 0; i < 3; i++) m = Math.min(m, distToSegment(p, tri[i], tri[(i + 1) % 3]));
  return m;
}

function triCentroid(tri) {
  return { x: (tri[0].x + tri[1].x + tri[2].x) / 3, y: (tri[0].y + tri[1].y + tri[2].y) / 3 };
}

function triInradius(tri) {
  const area = Math.abs((tri[1].x - tri[0].x) * (tri[2].y - tri[0].y) - (tri[2].x - tri[0].x) * (tri[1].y - tri[0].y)) / 2;
  const per = Math.hypot(tri[1].x - tri[0].x, tri[1].y - tri[0].y)
    + Math.hypot(tri[2].x - tri[1].x, tri[2].y - tri[1].y)
    + Math.hypot(tri[0].x - tri[2].x, tri[0].y - tri[2].y) || 1;
  return (2 * area) / per;
}

function addDrumFromTriangle(vertices) {
  const tri = vertices.map((q) => ({ x: q.x, y: q.y }));
  // keep the drawn triangle on screen
  const minX = Math.min(tri[0].x, tri[1].x, tri[2].x), maxX = Math.max(tri[0].x, tri[1].x, tri[2].x);
  const minY = Math.min(tri[0].y, tri[1].y, tri[2].y), maxY = Math.max(tri[0].y, tri[1].y, tri[2].y);
  let dx = 0, dy = 0;
  const m = 26;
  if (minX < m) dx = m - minX;
  if (maxX + dx > view.w - m) dx = view.w - m - maxX;
  if (minY < m + 56) dy = m + 56 - minY;
  if (maxY + dy > view.h - m - 40) dy = view.h - m - 40 - maxY;
  for (const q of tri) { q.x += dx; q.y += dy; }
  const c = triCentroid(tri);
  let r = 0;
  for (const q of tri) r = Math.max(r, Math.hypot(q.x - c.x, q.y - c.y));
  const inst = {
    id: S.idSeq++, type: 'drum', cx: c.x, cy: c.y, r,
    tri, inradius: Math.max(12, triInradius(tri)),
    hits: [], wasInside: false, born: performance.now(),
  };
  S.instruments.push(inst);
  return inst;
}

// the middle of the triangle is one sound, the sides are another
function drumZone(inst, p) {
  return distToTriEdges(p, inst.tri) < inst.inradius * 0.45 ? 'edge' : 'center';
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
      if (pointInTriangle(p, inst.tri) || distToTriEdges(p, inst.tri) <= 8) return inst;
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
      d = pointInTriangle(p, inst.tri) ? 0 : distToTriEdges(p, inst.tri);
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
    toast('Shape not clear - draw a square, a triangle or a line');
    return null;
  }
  if (res.snapped) toast('Snapped to ' + (res.type === 'swipe' ? 'line' : res.type), 1200);
  let inst = null;
  if (res.type === 'square') {
    inst = addPiano(res.bbox);
    toast('Piano ready');
  } else if (res.type === 'triangle') {
    inst = addDrumFromTriangle(res.vertices);
    toast('Drum ready');
  } else if (res.type === 'swipe') {
    inst = addGuitar(res.start, res.end);
    toast('String ready');
  }
  if (inst) { inst.fromShape = res.type; S.guide = null; }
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

// Index-finger bend: 0 = straight (not pressing), 1 = fully curled (hardest).
// A camera cannot feel pressure, so the bend is what sets how hard a hit is.
function jointAngle(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y;
  const v2x = c.x - b.x, v2y = c.y - b.y;
  const n1 = Math.hypot(v1x, v1y) || 1, n2 = Math.hypot(v2x, v2y) || 1;
  const cos = clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1);
  return (Math.acos(cos) * 180) / Math.PI;   // 180 = straight
}

function fingerBend(lm) {
  if (!lm || lm.length < 21) return 0;
  const a1 = jointAngle(lm[5], lm[6], lm[7]);   // knuckle -> first joint -> second joint
  const a2 = jointAngle(lm[6], lm[7], lm[8]);   // first -> second -> fingertip
  const bendDeg = (180 - a1) + (180 - a2);      // 0 straight, ~250 fully curled
  const d = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
  const seg = d(lm[5], lm[6]) + d(lm[6], lm[7]) + d(lm[7], lm[8]) || 1e-6;
  const reach = d(lm[5], lm[8]) / seg;          // 1 straight, ~0.3 curled
  const byAngle = clamp((bendDeg - 18) / 150, 0, 1);
  const byReach = clamp((0.95 - reach) / 0.5, 0, 1);
  return clamp(0.55 * byAngle + 0.45 * byReach, 0, 1);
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
  return { landmarks: lm, fingers: fingerCount(lm), tip: mapPoint(lm[8]), bend: fingerBend(lm) };
}

function readDemoHand() {
  if (!S.demoPresent || !S.demoPos) return null;
  return { landmarks: null, fingers: S.demoFingers, tip: { x: S.demoPos.x, y: S.demoPos.y }, bend: S.demoBend };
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
  const all = S.stroke;
  S.stroke = [];
  S.pendingBreak = false;
  if (!all || all.length < 6) return;
  // dots split the ink: the longest unbroken line is the shape
  const runs = [];
  let run = [];
  for (const q of all) {
    if (q.brk) { if (run.length) runs.push(run); run = []; continue; }
    run.push(q);
  }
  if (run.length) runs.push(run);
  runs.sort((a, b) => b.length - a.length);
  const pts = runs[0] || all;
  if (pts.length < 6) return;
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
    const xs = inst.tri.map((q) => q.x), ys = inst.tri.map((q) => q.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const mx = clamp(dx, -minX + 10, view.w - 10 - maxX);
    const my = clamp(dy, -minY + 64, view.h - 40 - maxY);
    for (const q of inst.tri) { q.x += mx; q.y += my; }
    inst.cx += mx; inst.cy += my;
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
// The camera cannot feel pressure, so the strength of a hit comes from the bend
// of the index finger: straight finger = not pressing, half curled = medium,
// fully curled = hardest. Never from speed, never from depth towards the camera.
const PRESS_MIN = 0.12;   // under this the finger counts as not pressing

function pressureToVel(bend) {
  const t = clamp((bend - PRESS_MIN) / (1 - PRESS_MIN), 0, 1);
  return Math.round((0.18 + 0.82 * Math.pow(t, 0.85)) * 100) / 100;
}

function pressVel() { return pressureToVel(S.bendSmooth); }
function isPressing() { return S.bendSmooth > PRESS_MIN; }

function addContact(p, kind, vel) {
  S.contacts.push({ x: p.x, y: p.y, t: performance.now(), kind, vel });
  if (S.contacts.length > 40) S.contacts.shift();
  // touching an instrument is playing, not drawing: drop the current stroke
  S.stroke = [];
  S.strokeBlocked = true;
}

function touchPiano(inst, p, now) {
  const key = pianoKeyAt(inst, p);
  if (!key || !isPressing()) { inst.activeMidi = null; inst.strikeBend = 0; return; }
  const bend = S.bendSmooth;
  const vel = pressVel();
  const sameKey = key.midi === inst.activeMidi;
  // a new key, or the same key pressed harder: that is a new strike
  const harder = sameKey && bend - (inst.strikeBend || 0) > 0.22 && now - (inst.lastHitAt || 0) > 110;
  if (!sameKey || harder) {
    inst.activeMidi = key.midi;
    inst.lastHitAt = now;
    inst.strikeBend = bend;
    inst.pressed.set(key.midi, { t: now, v: vel });
    S.lastSound = { type: 'piano', midi: key.midi, vel, bend: +bend.toFixed(2), t: now };
    audio.playPiano(key.midi, vel);
    addContact(p, 'piano', vel);
  }
}

function touchDrum(inst, p, now) {
  const inside = pointInTriangle(p, inst.tri) || distToTriEdges(p, inst.tri) <= 8;
  if (!inside) { inst.wasInside = false; inst.strikeBend = 0; return; }
  const first = !inst.wasInside;
  inst.wasInside = true;
  const zone = drumZone(inst, p);
  if (!isPressing()) { inst.strikeBend = 0; inst.zone = zone; return; }
  const bend = S.bendSmooth;
  const vel = pressVel();
  const changed = inst.zone !== zone;
  const harder = bend - (inst.strikeBend || 0) > 0.22 && now - (inst.lastHitAt || 0) > 130;
  if (first || changed || harder) {
    inst.lastHitAt = now;
    inst.strikeBend = bend;
    inst.zone = zone;
    inst.hits.push({ t: now, edge: zone === 'edge', v: vel });
    S.lastSound = { type: 'drum', zone, vel, bend: +bend.toFixed(2), t: now };
    audio.playDrum(zone === 'edge' ? 'tak' : 'doum', vel);
    addContact(p, 'drum', vel);
  }
}

function touchGuitar(inst, prev, p, now) {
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
  if (!isPressing()) return;   // a straight finger crosses without sounding
  const bend = S.bendSmooth;
  const vel = pressVel();
  // where the string was struck: 0 = near the end (brighter), 1 = middle (warmer)
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1);
  const tone = Math.abs(t - 0.5) * 2;
  inst.vib = now;
  inst.plucked = now;
  inst.pluckAt = t;
  inst.lastHitAt = now;
  S.lastSound = { type: 'guitar', midi: inst.midi, vel, tone, bend: +bend.toFixed(2), t: now };
  audio.playGuitar(inst.midi, vel, tone);
  addContact(p, 'guitar', vel);
}

function touchFrame(p, prev, now) {
  for (const inst of S.instruments) {
    if (inst.type === 'piano') touchPiano(inst, p, now);
    else if (inst.type === 'drum') touchDrum(inst, p, now);
    else if (inst.type === 'guitar') touchGuitar(inst, prev, p, now);
  }
}

// ---------------------------------------------------------------- update
function update(now) {
  // hand
  let hand = null;
  if (S.sim && S.sim.landmarks) {
    const lm = S.sim.landmarks;
    hand = { landmarks: lm, fingers: fingerCount(lm), tip: mapPoint(lm[8]), bend: fingerBend(lm) };
  } else if (S.source === 'demo') hand = readDemoHand();
  else hand = readCameraHand(now);

  S.hand = hand;
  S.audioData = audio.levels();
  const rms = S.audioData.rms;
  S.level = S.level + (clamp(rms * 5.5, 0, 1) - S.level) * 0.35;
  S.bend = hand ? (hand.bend || 0) : 0;
  S.bendSmooth = S.bendSmooth + (S.bend - S.bendSmooth) * 0.5;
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

  if (p && S.mode !== 2 && S.mode !== 3) {
    // an instrument plays whenever the finger is on it, whatever the finger count
    const overInstrument = instrumentAt(p) !== null;
    touchFrame(p, S.prevTip, now);
    // a bent finger is a deliberate dot, and it works even though bending
    // drops the finger count to zero
    if (!overInstrument && isPressing()) {
      const ld = S.dots[S.dots.length - 1];
      if (!ld || Math.hypot(p.x - ld.x, p.y - ld.y) > 14) {
        S.dots.push({ x: p.x, y: p.y, t: now });
        if (S.dots.length > 80) S.dots.shift();
      }
      S.pendingBreak = true;
      S.strokeBlocked = false;
    }
    if (S.mode === 1) {
      if (!overInstrument) S.strokeBlocked = false;
      if (!overInstrument && !S.strokeBlocked && !isPressing()) {
      if (S.pendingBreak) {
        S.pendingBreak = false;
        if (S.stroke.length) S.stroke.push({ x: p.x, y: p.y, t: now, brk: true });
      }
      const last = S.stroke[S.stroke.length - 1];
      const jump = last && !last.brk ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
      if (last && jump > Math.max(150, view.w * 0.16)) {
        // a big jump = the hand was lost and came back, or another hand: close the stroke
        finalizeStroke(now);
        S.stroke = [{ x: p.x, y: p.y, t: now }];
      } else if (!last || jump > 3) {
        S.stroke.push({ x: p.x, y: p.y, t: now });
      }
      if (S.stroke.length > 4000) S.stroke.shift();
      }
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
    g.addColorStop(0, lit > 0 ? 'rgba(250,250,250,1)' : '#212121');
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

function triPath(c, tri, scale = 1) {
  const k = triCentroid(tri);
  c.beginPath();
  for (let i = 0; i < 3; i++) {
    const x = k.x + (tri[i].x - k.x) * scale;
    const y = k.y + (tri[i].y - k.y) * scale;
    if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
  }
  c.closePath();
}

function drawDrum(inst, now) {
  const { cx, cy, r } = inst;
  inst.hits = inst.hits.filter((h) => now - h.t < 700);

  const g = ctx.createRadialGradient(cx, cy - r * 0.2, r * 0.1, cx, cy, r);
  g.addColorStop(0, 'rgba(66,66,66,.88)');
  g.addColorStop(0.55, 'rgba(45,45,45,.88)');
  g.addColorStop(1, 'rgba(20,20,20,.9)');
  ctx.save();
  ctx.shadowColor = 'rgba(250,250,250,.38)';
  ctx.shadowBlur = 30;
  ctx.fillStyle = g;
  triPath(ctx, inst.tri);
  ctx.fill();
  ctx.restore();

  ctx.lineJoin = 'miter';
  ctx.strokeStyle = 'rgba(224,224,224,.6)';
  ctx.lineWidth = 3;
  triPath(ctx, inst.tri);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(158,158,158,.22)';
  ctx.lineWidth = 1.2;
  triPath(ctx, inst.tri, 0.62);
  ctx.stroke();
  triPath(ctx, inst.tri, 0.3);
  ctx.stroke();

  for (const hit of inst.hits) {
    const age = (now - hit.t) / 700;
    const hv = hit.v == null ? 1 : hit.v;
    const a = (hit.edge ? 0.7 : 0.75) * (1 - age) * (0.45 + 0.55 * hv);
    ctx.strokeStyle = hit.edge ? `rgba(224,224,224,${a})` : `rgba(158,158,158,${a})`;
    ctx.lineWidth = 3 * (1 - age) * (0.5 + 0.7 * hv) + 0.5;
    triPath(ctx, inst.tri, 0.35 + age * 0.75);
    ctx.stroke();
  }
}

function drawStroke() {
  const raw = S.stroke;
  if (!raw || raw.length < 2) return;
  // straight segments only: the path is simplified to its corners, no curves
  const runs = [];
  let run = [];
  for (const q of raw) {
    if (q.brk) { if (run.length > 1) runs.push(run); run = []; continue; }
    run.push(q);
  }
  if (run.length > 1) runs.push(run);
  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  ctx.miterLimit = 8;
  ctx.shadowColor = 'rgba(250,250,250,.85)';
  ctx.shadowBlur = 18;
  ctx.strokeStyle = 'rgba(250,250,250,.95)';
  ctx.lineWidth = 3.5;
  for (const r of runs) {
    const pts = simplifyPath(r, 6);
    if (pts.length < 2) continue;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
  }
  ctx.restore();
}

// dots only come from a bent finger, never from the path itself
function drawDots() {
  if (!S.dots.length) return;
  for (const d of S.dots) {
    ctx.save();
    ctx.fillStyle = 'rgba(250,250,250,.95)';
    ctx.shadowColor = 'rgba(250,250,250,.7)';
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.arc(d.x, d.y, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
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
  else if (inst.type === 'drum') triPath(ctx, inst.tri, 1.12);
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
  const color = S.mode === 2 ? '224,224,224' : S.mode === 3 ? '158,158,158' : '250,250,250';
  const hot = clamp(S.bendSmooth, 0, 1);   // the ring grows with the finger bend
  ctx.save();
  ctx.shadowColor = `rgba(${color},.9)`;
  ctx.shadowBlur = 18;
  ctx.strokeStyle = `rgba(${color},${0.55 + 0.4 * hot})`;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(p.x, p.y, 9 + hot * 14 + Math.sin(now / 220) * 1.4, 0, Math.PI * 2);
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
  drawDots();
  drawContacts(now);
  drawGuide(now);
  drawHand(now);
  drawScope(now);
  drawCorner(now);
}

// ---------------------------------------------------------------- HUD
const MODE_TEXT = {
  0: 'Waiting for hand',
  1: 'Draw - square / triangle / line',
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
  if (ui.recTime) ui.recTime.textContent = (deck.rec ? audio.recordedSeconds() : (deck.lastTake ? deck.lastTake.seconds : 0)).toFixed(1) + 's';
  if (ui.pressNum) {
    const b = Math.round(S.bendSmooth * 100);
    ui.pressNum.textContent = String(b);
    ui.pressChip.className = 'chip ghost' + (b > 60 ? ' hot' : b > 12 ? ' mid' : '');
  }
  ui.fpsChip.textContent = S.fps ? Math.round(S.fps) + ' fps' : '—';
}

// ---------------------------------------------------------------- loop
function frame(now) {
  requestAnimationFrame(frame);
  const dt = S.lastFrame ? now - S.lastFrame : 16;
  S.lastFrame = now;
  if (dt > 0 && dt < 500) S.fps = S.fps ? S.fps * 0.92 + (1000 / dt) * 0.08 : 1000 / dt;

  S.frames = (S.frames || 0) + 1;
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
  if (!S.instruments.length) setGuide('square');
  toast('Follow the line with one finger, or add an instrument above', 3000);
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
canvas.addEventListener('pointerdown', (e) => {
  if (S.source !== 'demo') return;
  S.demoBend = e.shiftKey ? 1 : 0.6;   // mouse has no joints: hold to press, shift = hard
});
window.addEventListener('pointerup', () => { S.demoBend = 0; });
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
  if (e.key === 'r' || e.key === 'R') toggleRecord();
  if (e.key === 'l' || e.key === 'L') toggleLoop();
  if (e.key === 'd' || e.key === 'D') {
    const on = document.body.classList.toggle('dim');
    toast(on ? 'Background dimmed' : 'Background normal', 1100);
  }
});

for (const b of document.querySelectorAll('#picker [data-inst]')) {
  b.addEventListener('click', () => addInstrument(b.dataset.inst));
}
const phraseBtn = $('btnPhrase');
if (phraseBtn) phraseBtn.addEventListener('click', playPhrase);

if (ui.infoBtn && ui.infoPanel) {
  ui.infoBtn.addEventListener('click', () => {
    const open = ui.infoPanel.classList.toggle('hidden') === false;
    ui.infoBtn.classList.toggle('on', open);
    ui.infoBtn.setAttribute('aria-expanded', String(open));
  });
}
if (ui.recBtn) ui.recBtn.addEventListener('click', toggleRecord);
if (ui.btnLoop) ui.btnLoop.addEventListener('click', toggleLoop);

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
  } else if (type === 'triangle') {
    const r = 150;
    const v = [0, 1, 2].map((i) => {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
      return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
    });
    for (let i = 0; i < 3; i++) {
      const a = v[i], b = v[(i + 1) % 3];
      for (let k = 0; k < 30; k++) {
        const t = k / 30;
        push(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
      }
    }
    push(v[0].x, v[0].y);
  } else {
    for (let i = 0; i <= 60; i++) push(cx - 260 + i * 9, cy + i * 0.6);
  }
  return createFromStroke(pts);
}

// test hook: a synthetic hand whose index tip sits at (nx, ny) in image space
// and whose index finger is bent by `bend` (0 straight, 1 fully curled)
function synthHand(nx, ny, bend = 0) {
  const L = 0.052;
  const th1 = (bend * 82 * Math.PI) / 180;
  const th2 = (bend * 74 * Math.PI) / 180;
  const rot = (v, a) => ({ x: v.x * Math.cos(a) + v.y * Math.sin(a), y: -v.x * Math.sin(a) + v.y * Math.cos(a) });
  const mcp5 = { x: nx, y: ny + 3 * L };
  const d1 = { x: 0, y: -1 };
  const d2 = rot(d1, th1);
  const d3 = rot(d2, th2);
  const p6 = { x: mcp5.x + d1.x * L, y: mcp5.y + d1.y * L };
  const p7 = { x: p6.x + d2.x * L, y: p6.y + d2.y * L };
  const p8 = { x: p7.x + d3.x * L, y: p7.y + d3.y * L };
  const shift = { x: nx - p8.x, y: ny - p8.y };
  const add = (p, s = 1) => ({ x: p.x + shift.x, y: p.y + shift.y, z: 0 });
  const lm = new Array(21);
  lm[5] = add(mcp5);
  lm[6] = add(p6);
  lm[7] = add(p7);
  lm[8] = add(p8);
  lm[0] = add({ x: mcp5.x, y: mcp5.y + 2.6 * L });
  // thumb
  lm[1] = add({ x: mcp5.x - 0.9 * L, y: mcp5.y + 2.1 * L });
  lm[2] = add({ x: mcp5.x - 1.7 * L, y: mcp5.y + 1.4 * L });
  lm[3] = add({ x: mcp5.x - 2.2 * L, y: mcp5.y + 0.8 * L });
  lm[4] = add({ x: mcp5.x - 2.5 * L, y: mcp5.y + 0.3 * L });
  // the three other fingers stay curled: this is a pointing hand
  const base = [9, 13, 17];
  const lens = [1.0, 1.15, 0.95];
  base.forEach((b, i) => {
    const k = lens[i];
    const mcp = { x: mcp5.x + (i + 1) * 0.9 * L, y: mcp5.y + 0.1 * L };
    // folded back into the palm: not an extended finger
    lm[b] = add(mcp);
    lm[b + 1] = add({ x: mcp.x + 0.06 * L, y: mcp.y - 0.55 * k * L });
    lm[b + 2] = add({ x: mcp.x + 0.1 * L, y: mcp.y + 0.35 * k * L });
    lm[b + 3] = add({ x: mcp.x + 0.14 * L, y: mcp.y + 0.9 * k * L });
  });
  return lm;
}

// ---------------------------------------------------------------- picker, guide, demo phrase
// The drawing is optional: an instrument can be dropped on the screen directly.
function addInstrument(kind) {
  const n = S.instruments.length;
  const off = (n % 3) * 44;
  let inst = null;
  if (kind === 'piano') {
    inst = addPiano({ x: view.w * 0.5 - 280 + off, y: view.h * 0.26 + off, w: Math.min(560, view.w * 0.7), h: 220 });
    toast('Piano added', 1200);
  } else if (kind === 'drum') {
    const cx = view.w * 0.27 + off, cy = view.h * 0.5 + off;
    inst = addDrumFromTriangle([
      { x: cx, y: cy - 150 },
      { x: cx + 132, y: cy + 78 },
      { x: cx - 132, y: cy + 78 },
    ]);
    toast('Drum added', 1200);
  } else {
    inst = addGuitar({ x: view.w * 0.2, y: view.h * 0.72 + off }, { x: view.w * 0.8, y: view.h * 0.62 + off });
    toast('String added', 1200);
  }
  S.guide = null;
  updateHud(true);
  return inst;
}

// the faint shape to trace the first time
function setGuide(type) {
  const cx = view.w * 0.5, cy = view.h * 0.42;
  const s = Math.min(view.w, view.h) * 0.3;
  let pts = [];
  if (type === 'square') {
    const c = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]];
    pts = c.map(([x, y]) => ({ x: cx + (x * s) / 2, y: cy + (y * s) / 2 }));
  } else if (type === 'triangle') {
    pts = [0, 1, 2, 0].map((i) => {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
      return { x: cx + Math.cos(a) * s * 0.62, y: cy + Math.sin(a) * s * 0.62 };
    });
  } else {
    pts = [{ x: cx - s * 0.9, y: cy }, { x: cx + s * 0.9, y: cy }];
  }
  S.guide = { type, pts };
}

function drawGuide(now) {
  if (!S.guide) return;
  const pts = S.guide.pts;
  const pulse = 0.35 + 0.25 * Math.sin(now / 420);
  ctx.save();
  ctx.setLineDash([10, 9]);
  ctx.lineDashOffset = -(now / 55) % 19;
  ctx.strokeStyle = `rgba(250,250,250,${pulse})`;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'miter';
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.stroke();
  ctx.setLineDash([]);
  // a marker where the finger should start
  ctx.fillStyle = `rgba(250,250,250,${0.4 + pulse * 0.4})`;
  ctx.beginPath();
  ctx.arc(pts[0].x, pts[0].y, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = '400 11px "Merriweather",Georgia,serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = `rgba(224,224,224,${0.5 + pulse * 0.3})`;
  ctx.fillText('FOLLOW THIS LINE', view.w / 2, pts[0].y - 26);
  ctx.restore();
}

// the demo phrase: play it, then he copies it
let phraseBusy = false;
async function playPhrase() {
  if (phraseBusy) return;
  phraseBusy = true;
  const notes = [60, 62, 64, 67, 69, 67, 64, 62];
  if (!audio.ctx) await audio.start();
  const piano = S.instruments.find((i) => i.type === 'piano');
  for (const midi of notes) {
    audio.playPiano(midi, 0.85);
    S.lastSound = { type: 'piano', midi, vel: 0.85, phrase: true, t: performance.now() };
    if (piano) piano.pressed.set(midi, { t: performance.now(), v: 0.85 });
    await new Promise((r) => setTimeout(r, 250));
  }
  phraseBusy = false;
  toast('Now you play it', 2000);
}

// ---------------------------------------------------------------- deck: record, loop, scope
// Everything here reads the real audio: the analyser's RMS/peak/spectrum and the
// samples the recorder captures. Nothing is a fake animation.
const deck = {
  sctx: null, cctx: null,
  buf: null, bctx: null,       // offscreen spectrum history, drawn 1px at a time
  grain: null, filaments: null,
  rec: false, loop: false, takes: 0, lastTake: null,
  lastScope: 0, lastCorner: 0, hitAt: 0,
};

function makeGrain(size) {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const x = c.getContext('2d');
  const img = x.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const v = Math.random();
    const g = v > 0.88 ? 250 : v > 0.62 ? 150 : v > 0.3 ? 64 : 10;
    img.data[i * 4] = g;
    img.data[i * 4 + 1] = g;
    img.data[i * 4 + 2] = g;
    img.data[i * 4 + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  return c;
}

function makeFilament() {
  const pts = [];
  let x = Math.random(), y = Math.random();
  for (let i = 0; i < 9; i++) {
    pts.push({ x, y });
    x = Math.min(1, Math.max(0, x + (Math.random() - 0.5) * 0.6));
    y = Math.min(1, Math.max(0, y + (Math.random() - 0.5) * 0.6));
  }
  return pts;
}

function makeFilaments() {
  return [0, 1, 2, 3, 4].map(makeFilament);
}

function initDeck() {
  if (!ui.scope || !ui.corner) return;
  deck.sctx = ui.scope.getContext('2d');
  deck.cctx = ui.corner.getContext('2d');
  deck.buf = document.createElement('canvas');
  deck.buf.width = 168;
  deck.buf.height = 52;
  deck.bctx = deck.buf.getContext('2d');
  deck.bctx.fillStyle = '#000';
  deck.bctx.fillRect(0, 0, deck.buf.width, deck.buf.height);
  deck.grain = makeGrain(150);
  deck.filaments = makeFilaments();
  sizeDeck();
}

function sizeDeck() {
  if (!ui.scope) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (const cv of [ui.scope, ui.corner]) {
    const r = cv.getBoundingClientRect();
    cv.width = Math.max(1, Math.round(r.width * dpr));
    cv.height = Math.max(1, Math.round(r.height * dpr));
  }
  if (deck.cctx) deck.cctx.lineJoin = 'round';
}

function drawScope(now) {
  if (!deck.sctx || !deck.buf) return;
  if (now - deck.lastScope < 33) return;
  deck.lastScope = now;
  const W = deck.buf.width, H = deck.buf.height, cy = (H - 1) / 2;
  const b = deck.bctx;
  // the history scrolls one column per frame
  b.globalCompositeOperation = 'copy';
  b.drawImage(deck.buf, -1, 0);
  b.globalCompositeOperation = 'source-over';

  const spec = S.audioData && S.audioData.spectrum;
  const level = S.level || 0;
  for (let y = 0; y < H; y++) {
    const d = Math.abs(y - cy) / cy;                     // 0 = centre, 1 = edge
    let v = 0;
    if (spec) {
      const bin = Math.min(spec.length - 1, Math.floor(Math.pow(d, 1.7) * spec.length * 0.42));
      v = spec[bin] / 255;
    }
    v = v * 0.9 + level * 0.45 * (1 - d);
    if (v < 0.05) continue;
    const q = Math.round(v * 4) / 4;                     // coarse steps: pixel look
    const g = Math.round(34 + 221 * q);
    b.fillStyle = 'rgb(' + g + ',' + g + ',' + g + ')';
    b.fillRect(W - 1, y, 1, 1);
  }
  // a torn band now and then: the glitch in the reference image
  if (Math.random() < 0.3 && level > 0.02) {
    const bandY = Math.floor(Math.random() * (H - 8));
    const bandH = 2 + Math.floor(Math.random() * 6);
    const shift = Math.round((Math.random() - 0.5) * 9);
    b.drawImage(deck.buf, 0, bandY, W, bandH, shift, bandY, W, bandH);
  }

  const c = deck.sctx, cw = ui.scope.width, ch = ui.scope.height;
  c.imageSmoothingEnabled = false;
  c.clearRect(0, 0, cw, ch);
  c.drawImage(deck.buf, 0, 0, W, H, 0, 0, cw, ch);
  // the centre line, so an empty scope still reads as an instrument
  c.fillStyle = 'rgba(158,158,158,.28)';
  c.fillRect(0, Math.round(ch / 2), cw, Math.max(1, Math.round(ch / H)));
}

function drawCorner(now) {
  if (!deck.cctx || !deck.grain) return;
  if (now - deck.lastCorner < 50) return;
  deck.lastCorner = now;
  const c = deck.cctx, W = ui.corner.width, H = ui.corner.height;
  const level = S.level || 0;
  const cx = W / 2, cy = H / 2;
  const r = W * 0.46 * (1 + level * 0.1);
  c.clearRect(0, 0, W, H);

  c.save();
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.clip();
  c.fillStyle = '#000';
  c.fillRect(0, 0, W, H);
  // the noise: brighter and denser the louder it gets
  const gs = deck.grain.width;
  const ox = Math.random() * gs, oy = Math.random() * gs;
  c.globalAlpha = 0.3 + Math.min(0.62, level * 1.5);
  for (let x = -gs; x < W + gs; x += gs) {
    for (let y = -gs; y < H + gs; y += gs) c.drawImage(deck.grain, x - ox, y - oy);
  }
  c.globalAlpha = 1;
  // the white threads, pushed around by the sound
  c.strokeStyle = 'rgba(250,250,250,.8)';
  c.lineWidth = Math.max(1, W / 100);
  for (const f of deck.filaments) {
    c.beginPath();
    f.forEach((p, i) => {
      const px = (0.1 + p.x * 0.8) * W + Math.sin(now / 320 + i * 1.3) * level * W * 0.09;
      const py = (0.1 + p.y * 0.8) * H + Math.cos(now / 280 + i * 1.7) * level * H * 0.09;
      if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
    });
    c.stroke();
  }
  c.restore();

  c.strokeStyle = 'rgba(250,250,250,.45)';
  c.lineWidth = Math.max(1, W / 90);
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.stroke();

  // a fresh strike tears new threads
  if (level > 0.14 && now - deck.hitAt > 240) {
    deck.hitAt = now;
    deck.filaments = makeFilaments();
  }
}

async function toggleRecord() {
  if (!deck.rec) {
    if (!audio.ctx) await audio.start();
    if (!audio.startRecorder()) { toast('Sound is not ready yet', 1600); return; }
    deck.rec = true;
    ui.recBtn.classList.add('on');
    ui.recTime.textContent = '0.0s';
    toast('Recording', 1100);
    // the microphone goes into the take, the scope and the corner disc
    const mic = await audio.startMic();
    if (!mic) toast('Recording · microphone blocked', 2200);
    return;
  }
  deck.rec = false;
  ui.recBtn.classList.remove('on');
  const take = audio.stopRecorder();
  audio.stopMic();
  if (!take) { toast('Nothing recorded', 1500); return; }
  deck.takes++;
  deck.lastTake = { bytes: take.wav.size, seconds: +take.seconds.toFixed(2) };
  audio.setLoopBuffer(take.buffer);
  ui.btnLoop.disabled = false;
  const name = 'hands-take-' + deck.takes + '.wav';
  const url = URL.createObjectURL(take.wav);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('Saved ' + name + ' · ' + take.seconds.toFixed(1) + 's', 2400);
}

function toggleLoop() {
  if (deck.loop) {
    audio.setLoop(false);
    deck.loop = false;
    ui.btnLoop.classList.remove('on');
    toast('Loop off', 1000);
    return;
  }
  if (!audio.setLoop(true)) { toast('Record something first', 1500); return; }
  deck.loop = true;
  ui.btnLoop.classList.add('on');
  toast('Loop on', 1000);
}

// how much is actually drawn on a canvas (for tests)
function inkOf(cv) {
  if (!cv || !cv.width) return 0;
  const g = cv.getContext('2d');
  const d = g.getImageData(0, 0, cv.width, cv.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 40) n++;
  return n;
}

// ---------------------------------------------------------------- boot
const QS = new URLSearchParams(location.search);
if (QS.has('paused')) S.paused = true;
window.addEventListener('resize', () => { resize(); sizeDeck(); });
resize();
initDeck();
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
        ...(i.type === 'drum' ? { cx: Math.round(i.cx), cy: Math.round(i.cy), r: Math.round(i.r), tri: i.tri.map((q) => [Math.round(q.x), Math.round(q.y)]) } : {}),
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
  bend(lm) { return fingerBend(lm); },
  pressure(bend) { return pressureToVel(bend); },
  tick(n = 1, step = 16) {
    let t = performance.now();
    for (let i = 0; i < n; i++) { t += step; update(t); }
    return S.frames || 0;
  },
  pressureNow() { return { bend: +S.bendSmooth.toFixed(3), vel: pressVel(), pressing: isPressing(), frames: S.frames || 0, sim: !!(S.sim && S.sim.landmarks), hand: !!S.hand }; },
  setBend(v) { S.demoBend = v; S.bendSmooth = v; return S.bendSmooth; },
  drumTri(index = 0) {
    const d = S.instruments.filter((i) => i.type === 'drum')[index];
    return d ? { tri: d.tri, inradius: d.inradius, cx: d.cx, cy: d.cy } : null;
  },
  drumHits(index = 0) {
    const d = S.instruments.filter((i) => i.type === 'drum')[index];
    return d ? d.hits.map((h) => ({ edge: h.edge, v: h.v })) : [];
  },
  strokePoints() { return S.stroke.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })); },
  contacts() { return S.contacts.length; },
  simHand(x, y, bend = 0) {
    if (S.phase !== 'live') startDemo();
    S.source = 'demo';
    video.classList.add('hidden');
    const vw = video.videoWidth || 1280, vh = video.videoHeight || 720;
    const scale = Math.max(view.w / vw, view.h / vh);
    const dw = vw * scale, dh = vh * scale;
    const ox = (view.w - dw) / 2, oy = (view.h - dh) / 2;
    const nx = (view.w - x - ox) / dw;
    const ny = (y - oy) / dh;
    S.sim = { landmarks: synthHand(nx, ny, bend) };
    return S.sim.landmarks;
  },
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
  clear() { S.instruments = []; S.stroke = []; S.dots = []; updateHud(true); },
  deck() {
    return {
      rec: deck.rec, loop: deck.loop, takes: deck.takes, lastTake: deck.lastTake,
      seconds: audio.recordedSeconds(), level: +S.level.toFixed(3),
      rms: +(S.audioData ? S.audioData.rms : 0).toFixed(4),
      spectrumPeak: S.audioData && S.audioData.spectrum ? Math.max(...S.audioData.spectrum) : 0,
      scopeInk: inkOf(ui.scope), cornerInk: inkOf(ui.corner),
      recTime: ui.recTime ? ui.recTime.textContent : null,
      mic: audio.micOn(), micError: audio.micError || null, dots: S.dots.length,
      loopDisabled: ui.btnLoop ? ui.btnLoop.disabled : null,
    };
  },
  record(on) { if (!!on !== deck.rec) toggleRecord(); return deck.rec; },
  loop(on) { if (!!on !== deck.loop) toggleLoop(); return deck.loop; },
  playNote(midi = 60, vel = 0.8) { audio.playPiano(midi, vel); return true; },
  add(kind) { return addInstrument(kind); },
  phrase() { playPhrase(); return true; },
  guide() { return S.guide ? S.guide.type : null; },
  showGuide(type = 'square') { setGuide(type); return S.guide ? S.guide.type : null; },
  notes() { return { white: WHITE_NOTES.slice(), guitar: GUITAR_NOTES.slice() }; },
};
