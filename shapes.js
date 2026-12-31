// Recognise the shape drawn in the air.
// Input: {x,y,t} points in screen space (CSS px).
// Output: {type:'square'|'triangle'|'swipe', ...} or null.
// The ink is a polyline: every stroke is simplified to straight segments (RDP),
// so there are no curves anywhere - a triangle is a triangle, a square a square.

export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function pathLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]);
  return L;
}

// Ramer-Douglas-Peucker: keep only the points that carry the shape.
// The result is the polyline that gets drawn and measured - straight segments only.
export function simplifyPath(pts, eps = 5) {
  if (!pts || pts.length < 3) return (pts || []).slice();
  return rdp(pts, eps);
}

function perpDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return dist(p, a);
  return Math.abs(dx * (a.y - p.y) - (a.x - p.x) * dy) / len;
}

// evenly spaced points along the path
export function resample(pts, count = 200) {
  if (pts.length < 2) return pts.slice();
  const total = pathLength(pts);
  if (total < 1) return pts.slice();
  const step = total / (count - 1);
  const out = [pts[0]];
  let acc = 0;
  let i = 1;
  let prev = pts[0];
  while (i < pts.length && out.length < count) {
    const d = dist(prev, pts[i]);
    if (acc + d >= step) {
      const t = (step - acc) / (d || 1);
      const p = {
        x: prev.x + (pts[i].x - prev.x) * t,
        y: prev.y + (pts[i].y - prev.y) * t,
        t: prev.t,
      };
      out.push(p);
      prev = p;
      acc = 0;
    } else {
      acc += d;
      prev = pts[i];
      i++;
    }
  }
  while (out.length < count) out.push(pts[pts.length - 1]);
  return out;
}

function bboxOf(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function centroidOf(pts) {
  let x = 0, y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}

function polygonArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

// simplify the path (Ramer-Douglas-Peucker) to count corners
function rdp(pts, eps) {
  if (pts.length < 3) return pts.slice();
  let maxD = -1, idx = 0;
  let a = pts[0], b = pts[pts.length - 1];
  if (dist(a, b) < 1e-6) {
    // closed path: the ends are the same point, so split on the farthest one
    let far = 1, fd = -1;
    for (let i = 1; i < pts.length; i++) {
      const d = dist(a, pts[i]);
      if (d > fd) { fd = d; far = i; }
    }
    b = pts[far];
  }
  const ab = dist(a, b) || 1;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const d = Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / ab;
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > eps) {
    const left = rdp(pts.slice(0, idx + 1), eps);
    const right = rdp(pts.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [a, b];
}

// turning curve: at each point, the angle between in and out direction
function turnProfile(smooth, window = 5) {
  const n = smooth.length;
  const turns = new Array(n).fill(0);
  for (let i = window; i < n - window; i++) {
    const a = smooth[i - window], b = smooth[i], c = smooth[i + window];
    const v1x = b.x - a.x, v1y = b.y - a.y;
    const v2x = c.x - b.x, v2y = c.y - b.y;
    const n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y);
    if (n1 < 1e-6 || n2 < 1e-6) continue;
    let cos = (v1x * v2x + v1y * v2y) / (n1 * n2);
    cos = Math.max(-1, Math.min(1, cos));
    turns[i] = (Math.acos(cos) * 180) / Math.PI;
  }
  return turns;
}

function percentile(arr, p) {
  const v = arr.slice().sort((a, b) => a - b);
  if (!v.length) return 0;
  return v[Math.min(v.length - 1, Math.floor(v.length * p))] || 0;
}

// count sharp corners (local peaks above the threshold, spaced apart)
function countCorners(turns, thr = 26, minGap = 10) {
  let count = 0, last = -1e9;
  for (let i = 3; i < turns.length - 3; i++) {
    if (turns[i] < thr) continue;
    let peak = true;
    for (let k = -3; k <= 3; k++) if (turns[i + k] > turns[i]) { peak = false; break; }
    if (peak && i - last > minGap) { count++; last = i; }
  }
  return count;
}

// the corners themselves, taken from the simplified polyline, strongest first
function cornerList(pts, closed) {
  const body = closed && pts.length > 3 && dist(pts[0], pts[pts.length - 1]) < 12
    ? pts.slice(0, -1)
    : pts.slice();
  const corners = [];
  if (body.length >= 3) {
    for (let i = 0; i < body.length; i++) {
      const prev = body[(i - 1 + body.length) % body.length];
      const here = body[i];
      const next = body[(i + 1) % body.length];
      const v1x = here.x - prev.x, v1y = here.y - prev.y;
      const v2x = next.x - here.x, v2y = next.y - here.y;
      const n1 = Math.hypot(v1x, v1y) || 1, n2 = Math.hypot(v2x, v2y) || 1;
      const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (n1 * n2)));
      const ang = (Math.acos(cos) * 180) / Math.PI;
      if (ang > 15) corners.push({ p: here, ang, i });
    }
  }
  return corners;
}

// the three points that best describe a closed shape with no clear corners
function spreadTriple(pts) {
  const all = pts.slice();
  const a = all[0];
  let b = all[0], bd = -1;
  for (const q of all) { const d = dist(a, q); if (d > bd) { bd = d; b = q; } }
  let c = all[0], cd = -1;
  for (const q of all) { const d = perpDistance(q, a, b); if (d > cd) { cd = d; c = q; } }
  return [a, b, c];
}

export function classifyStroke(rawPoints, opts = {}) {
  const minLen = opts.minLength ?? 110;
  // drop points that are very close together (hand tremor)
  const pts = [];
  for (const p of rawPoints) {
    if (!pts.length || dist(pts[pts.length - 1], p) > 3) pts.push(p);
  }
  if (pts.length < 6) return null;

  const total = pathLength(pts);
  if (total < minLen) return null;

  const bb = bboxOf(pts);
  const start = pts[0], end = pts[pts.length - 1];
  const gap = dist(start, end);
  const closedness = 1 - Math.min(1, gap / total);   // 1 = fully closed
  const straightness = gap / total;                   // 1 = a straight line
  const center = centroidOf(pts);

  // radius statistics
  let sum = 0, sum2 = 0;
  for (const p of pts) {
    const r = dist(p, center);
    sum += r; sum2 += r * r;
  }
  const meanR = sum / pts.length;
  const variance = Math.max(0, sum2 / pts.length - meanR * meanR);
  const cv = meanR > 1 ? Math.sqrt(variance) / meanR : 1;

  const smooth = resample(pts, 200);
  const turns = turnProfile(smooth);
  const turn = percentile(turns, 0.92);
  const corners = countCorners(turns, 26, 10);
  const fill = bb.w > 1 && bb.h > 1 ? polygonArea(smooth) / (bb.w * bb.h) : 0;
  const aspect = bb.w > 1 && bb.h > 1 ? Math.min(bb.w, bb.h) / Math.max(bb.w, bb.h) : 0;

  const base = { bbox: bb, center, meanR, cv, turn, corners, fill, closedness, straightness, length: total, aspect };

  // ---------- closed: square (fills the box) or triangle (fills half of it) ----------
  if (closedness > 0.5) {
    const body = smooth.slice();
    if (body.length > 3 && dist(body[0], body[body.length - 1]) < 3) body.pop();
    const simplified = rdp(body, Math.max(8, total * 0.05));
    // a square fills its box, a triangle fills half of it
    if (fill >= 0.72 && corners >= 3) {
      return { type: 'square', score: Math.min(1, fill) * closedness, ...base };
    }
    if (fill >= 0.34 && fill < 0.66 && aspect > 0.28) {
      let vertices;
      const list = cornerList(simplified, true);
      if (list.length >= 3) {
        vertices = list.slice().sort((p, q) => q.ang - p.ang).slice(0, 3).sort((p, q) => p.i - q.i).map((c) => c.p);
      } else {
        vertices = spreadTriple(simplified);
      }
      const spread = Math.max(dist(vertices[0], vertices[1]), dist(vertices[1], vertices[2]), dist(vertices[2], vertices[0]));
      if (spread < 40) return null;
      return { type: 'triangle', score: (1 - Math.abs(fill - 0.5) * 2) * closedness, vertices, ...base };
    }
    return null;
  }

  // ---------- open: a line (swipe) ----------
  if (straightness > 0.72 && total > 120) {
    return { type: 'swipe', score: straightness, start, end, ...base };
  }

  // ---------- nothing exact: snap to the nearest shape that makes sense ----------
  return snapFit(pts, bb, start, end, center);
}

// Fit the stroke against each ideal shape and take the closest one. A rough
// drawing becomes the shape it was meant to be, built from the ideal geometry.
function meanErr(pts, poly) {
  let sum = 0;
  for (const p of pts) {
    let m = Infinity;
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i], b = poly[i + 1];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy || 1;
      let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      m = Math.min(m, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
    }
    sum += m;
  }
  return sum / Math.max(1, pts.length);
}

function snapFit(pts, bb, start, end, center) {
  if (pts.length < 6) return null;
  const scale = Math.max(bb.w, bb.h, 1);
  const cands = [];
  cands.push({ type: 'swipe', err: meanErr(pts, [start, end]), start, end });
  const sq = [
    { x: bb.x, y: bb.y }, { x: bb.x + bb.w, y: bb.y },
    { x: bb.x + bb.w, y: bb.y + bb.h }, { x: bb.x, y: bb.y + bb.h },
    { x: bb.x, y: bb.y },
  ];
  cands.push({ type: 'square', err: meanErr(pts, sq) });
  const t1 = [
    { x: center.x, y: bb.y }, { x: bb.x + bb.w, y: bb.y + bb.h },
    { x: bb.x, y: bb.y + bb.h }, { x: center.x, y: bb.y },
  ];
  const t2 = [
    { x: bb.x, y: bb.y }, { x: bb.x + bb.w, y: bb.y },
    { x: center.x, y: bb.y + bb.h }, { x: bb.x, y: bb.y },
  ];
  const e1 = meanErr(pts, t1), e2 = meanErr(pts, t2);
  cands.push({ type: 'triangle', err: Math.min(e1, e2), vertices: (e1 <= e2 ? t1 : t2).slice(0, 3) });
  for (const c of cands) c.score = Math.max(0, 1 - c.err / (scale * 0.22));
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  if (!best || best.score < 0.3) return null;
  const out = { type: best.type, score: best.score, snapped: true, bbox: bb, center, start, end };
  if (best.vertices) out.vertices = best.vertices;
  return out;
}
