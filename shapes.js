// Recognise the shape drawn in the air.
// Input: {x,y,t} points in screen space (CSS px).
// Output: {type:'square'|'circle'|'swipe', ...} or null.

export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function pathLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]);
  return L;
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
  const a = pts[0], b = pts[pts.length - 1];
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

  // radius statistics (for the circle)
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

  const base = { bbox: bb, center, meanR, cv, turn, corners, fill, closedness, straightness, length: total };
  const aspect = bb.w > 1 && bb.h > 1 ? Math.min(bb.w, bb.h) / Math.max(bb.w, bb.h) : 0;

  // ---------- closed: circle or square ----------
  if (closedness > 0.55) {
    const squareish = corners >= 3 && fill > 0.55 && turn > 24;
    const circleish = turn < 30 && cv < 0.35 && aspect > 0.35;
    if (circleish && !squareish) {
      return { type: 'circle', score: (1 - turn / 90) * closedness, ...base };
    }
    if (squareish) {
      return { type: 'square', score: Math.min(1, fill) * closedness, ...base };
    }
    if (turn < 45 && cv < 0.45) return { type: 'circle', score: 0.5, ...base };
    if (corners >= 2 && fill > 0.45) return { type: 'square', score: 0.5, ...base };
    return null;
  }

  // ---------- open: a line (swipe) ----------
  if (straightness > 0.72 && total > 120) {
    return { type: 'swipe', score: straightness, start, end, ...base };
  }
  return null;
}
