// Pen tracking: a median-of-three prefilter, then a One Euro filter (adaptive
// cutoff: heavy smoothing when the finger is still, almost none when it moves),
// a small deadband and a spike gate. Replaces the old fixed EMA blend.
export class OneEuro {
  constructor(minCutoff = 1.2, beta = 0.02, dCutoff = 1.0) {
    this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
    this.x = null; this.dx = 0; this.t = null;
  }
  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  reset() { this.x = null; this.dx = 0; this.t = null; }
  filter(x, t) {
    if (this.x === null) { this.x = x; this.t = t; return x; }
    let dt = (t - this.t) / 1000;
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.25) dt = 0.25;
    const dx = (x - this.x) / dt;
    const ad = OneEuro.alpha(this.dCutoff, dt);
    this.dx = ad * dx + (1 - ad) * this.dx;
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    const a = OneEuro.alpha(cutoff, dt);
    this.x = a * x + (1 - a) * this.x;
    this.t = t;
    return this.x;
  }
}

export class PenFilter {
  constructor(opts = {}) {
    this.fx = new OneEuro(opts.minCutoff ?? 1.2, opts.beta ?? 0.02, opts.dCutoff ?? 1.0);
    this.fy = new OneEuro(opts.minCutoff ?? 1.2, opts.beta ?? 0.02, opts.dCutoff ?? 1.0);
    this.deadband = opts.deadband ?? 0.6;
    this.spikeScale = opts.spikeScale ?? 0.22;   // of the screen diagonal
    this.diag = opts.diag ?? Math.hypot(1280, 720);
    this.raw = [];
    this.out = null;
    this.spikes = 0;
  }
  reset() {
    this.fx.reset(); this.fy.reset();
    this.raw = []; this.out = null; this.spikes = 0;
  }
  setView(w, h) { this.diag = Math.hypot(w, h); }
  // p = {x, y} in screen pixels, t = ms
  push(p, t) {
    const last = this.raw[this.raw.length - 1];
    // spike gate: a single frame that teleports is ignored (needs two in a row to count)
    if (last && this.out) {
      const jump = Math.hypot(p.x - this.out.x, p.y - this.out.y);
      if (jump > this.diag * this.spikeScale) {
        this.spikes++;
        if (this.spikes < 2) return this.out;
      }
    }
    this.spikes = 0;
    this.raw.push({ x: p.x, y: p.y });
    if (this.raw.length > 3) this.raw.shift();
    const n = this.raw.length;
    const medX = n < 3 ? p.x : [this.raw[0].x, this.raw[1].x, this.raw[2].x].sort((a, b) => a - b)[1];
    const medY = n < 3 ? p.y : [this.raw[0].y, this.raw[1].y, this.raw[2].y].sort((a, b) => a - b)[1];
    let x = this.fx.filter(medX, t);
    let y = this.fy.filter(medY, t);
    if (this.out) {
      if (Math.abs(x - this.out.x) < this.deadband) x = this.out.x;
      if (Math.abs(y - this.out.y) < this.deadband) y = this.out.y;
    }
    this.out = { x, y };
    return this.out;
  }
  get value() { return this.out; }
}
