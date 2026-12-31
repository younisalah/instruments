// All sound is Web Audio API - no audio files.

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

export function midiToFreq(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}
export function noteName(m) {
  return NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.analyser = null;
    this.ksCache = new Map();
    this.noise = null;
  }

  async start() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch (e) {} }
      return this.ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 22;
    comp.ratio.value = 5;
    comp.attack.value = 0.004;
    comp.release.value = 0.22;

    const master = ctx.createGain();
    master.gain.value = 0.8;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;

    master.connect(comp);
    comp.connect(analyser);
    analyser.connect(ctx.destination);

    this.ctx = ctx;
    this.master = master;
    this.analyser = analyser;
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) {} }
    return ctx;
  }

  peak() {
    if (!this.analyser) return 0;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    let p = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = Math.abs(buf[i]);
      if (v > p) p = v;
    }
    return p;
  }

  noiseBuffer(ctx) {
    if (this.noise && this.noise.sampleRate === ctx.sampleRate) return this.noise;
    const len = Math.floor(ctx.sampleRate * 1.2);
    const b = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.noise = b;
    return b;
  }

  // ---------------- piano ----------------
  synthPiano(ctx, out, midi, vel = 1, when = 0) {
    const f = midiToFreq(midi);
    const t = when;
    const g = ctx.createGain();
    g.gain.value = 0;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    // a hard hit is brighter (more harmonics), a soft one warmer
    lp.frequency.value = Math.min(12000, f * (3.2 + 8.4 * clamp01(vel)));
    lp.Q.value = 0.3 + 0.5 * clamp01(vel);

    const parts = [
      [1, 1.0, 'triangle', 0],
      [2, 0.34, 'sine', 0.6],
      [3, 0.13, 'sine', 1.1],
      [4.02, 0.06, 'sine', 1.7],
    ];
    for (const [mult, amp, type, detune] of parts) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f * mult;
      o.detune.value = detune;
      const og = ctx.createGain();
      og.gain.value = amp;
      o.connect(og);
      og.connect(lp);
      o.start(t);
      o.stop(t + 2.4);
    }
    lp.connect(g);
    g.connect(out);

    const v = clamp01(vel);
    const peak = 0.34 * Math.pow(v, 1.35);
    const atk = 0.016 - 0.011 * v;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + atk);
    g.gain.exponentialRampToValueAtTime(peak * (0.36 + 0.1 * v), t + 0.16);
    g.gain.exponentialRampToValueAtTime(0.0006, t + 1.9);
  }

  playPiano(midi, vel = 1) {
    if (!this.ctx) return;
    this.synthPiano(this.ctx, this.master, midi, vel, this.ctx.currentTime + 0.002);
  }

  // ---------------- string (Karplus-Strong) ----------------
  ksBuffer(ctx, midi) {
    const key = ctx.sampleRate + ':' + midi;
    if (this.ksCache.has(key)) return this.ksCache.get(key);
    const sr = ctx.sampleRate;
    const f = midiToFreq(midi);
    const N = Math.max(2, Math.round(sr / f));
    const dur = 3.2;
    const len = Math.floor(sr * dur);
    const buf = ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);

    // excitation: lightly filtered noise
    const ex = new Float32Array(N);
    let prev = 0;
    for (let i = 0; i < N; i++) {
      const n = Math.random() * 2 - 1;
      prev = 0.55 * prev + 0.45 * n;
      ex[i] = prev;
    }
    const decay = 0.99972;
    for (let i = 0; i < len; i++) {
      if (i < N) d[i] = ex[i];
      else {
        const a = d[i - N];
        const b = i - N - 1 >= 0 ? d[i - N - 1] : 0;
        d[i] = 0.5 * (a + b) * decay;
      }
    }
    // gentle fade at the tail
    const fade = Math.floor(sr * 0.25);
    for (let i = 0; i < fade; i++) {
      d[len - 1 - i] *= i / fade;
    }
    this.ksCache.set(key, buf);
    return buf;
  }

  // brightness: 1 = struck near the end (brighter/drier), 0 = middle of the string (warmer/fuller)
  synthGuitar(ctx, out, midi, vel = 1, when = 0, warmth = 0.5) {
    const w = clamp01(warmth);   // 1 = near the end
    const src = ctx.createBufferSource();
    src.buffer = this.ksBuffer(ctx, midi);
    const bp = ctx.createBiquadFilter();
    bp.type = 'peaking';
    bp.frequency.value = 2400;
    bp.gain.value = 1.5 + 4.5 * (1 - w);
    bp.Q.value = 0.8;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 60 + 230 * w;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 13000 - 4200 * w;
    const g = ctx.createGain();
    g.gain.value = 0.55 * Math.pow(clamp01(vel), 1.25);
    src.connect(hp);
    hp.connect(bp);
    bp.connect(lp);
    lp.connect(g);
    g.connect(out);
    src.start(when);
  }

  playGuitar(midi, vel = 1, brightness = 0.5) {
    if (!this.ctx) return;
    this.synthGuitar(this.ctx, this.master, midi, vel, this.ctx.currentTime + 0.002, brightness);
  }

  // ---------------- drum ----------------
  synthDrum(ctx, out, kind = 'doum', vel = 1, when = 0) {
    const t = when;
    const g = ctx.createGain();
    g.connect(out);

    if (kind === 'doum') {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(190, t);
      o.frequency.exponentialRampToValueAtTime(52, t + 0.13);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.linearRampToValueAtTime(0.75 * vel, t + 0.006);
      og.gain.exponentialRampToValueAtTime(0.0006, t + 0.42);
      o.connect(og);
      og.connect(g);
      o.start(t);
      o.stop(t + 0.5);

      const n = ctx.createBufferSource();
      n.buffer = this.noiseBuffer(ctx);
      const nf = ctx.createBiquadFilter();
      nf.type = 'lowpass';
      nf.frequency.value = 700 + 900 * clamp01(vel);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.22 * Math.pow(clamp01(vel), 1.3), t);
      ng.gain.exponentialRampToValueAtTime(0.0005, t + 0.06);
      n.connect(nf); nf.connect(ng); ng.connect(g);
      n.start(t); n.stop(t + 0.1);
    } else {
      // tak: the drum edge
      const n = ctx.createBufferSource();
      n.buffer = this.noiseBuffer(ctx);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1750 + 950 * clamp01(vel);
      bp.Q.value = 1.1;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.linearRampToValueAtTime(0.42 * Math.pow(clamp01(vel), 1.3), t + 0.003);
      ng.gain.exponentialRampToValueAtTime(0.0005, t + 0.16);
      n.connect(bp); bp.connect(ng); ng.connect(g);
      n.start(t); n.stop(t + 0.2);

      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(420, t);
      o.frequency.exponentialRampToValueAtTime(240, t + 0.09);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.linearRampToValueAtTime(0.18 * vel, t + 0.004);
      og.gain.exponentialRampToValueAtTime(0.0004, t + 0.12);
      o.connect(og); og.connect(g);
      o.start(t); o.stop(t + 0.16);
    }
  }

  playDrum(kind = 'doum', vel = 1) {
    if (!this.ctx) return;
    this.synthDrum(this.ctx, this.master, kind, vel, this.ctx.currentTime + 0.002);
  }

  // ---------------- what the sound is doing right now ----------------
  // Real analyser data: RMS + peak from the waveform, spectrum from the FFT.
  // When the microphone is open its signal is mixed in, so the scope and the
  // corner disc follow the voice as well as the instruments.
  levels() {
    if (!this.analyser) return { rms: 0, peak: 0, spectrum: null };
    if (!this._td) {
      this._td = new Float32Array(this.analyser.fftSize);
      this._fd = new Uint8Array(this.analyser.frequencyBinCount);
    }
    this.analyser.getFloatTimeDomainData(this._td);
    this.analyser.getByteFrequencyData(this._fd);
    let sum = 0, peak = 0;
    for (let i = 0; i < this._td.length; i++) {
      const v = this._td[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    let rms = Math.sqrt(sum / this._td.length);
    let spectrum = this._fd;
    const m = this.micAnalyser;
    if (m) {
      if (!this._mtd) {
        this._mtd = new Float32Array(m.fftSize);
        this._mfd = new Uint8Array(m.frequencyBinCount);
      }
      m.getFloatTimeDomainData(this._mtd);
      m.getByteFrequencyData(this._mfd);
      let ms = 0, mp = 0;
      for (let i = 0; i < this._mtd.length; i++) {
        const v = this._mtd[i];
        ms += v * v;
        const a = Math.abs(v);
        if (a > mp) mp = a;
      }
      rms = Math.max(rms, Math.sqrt(ms / this._mtd.length));
      peak = Math.max(peak, mp);
      if (this._mfd.length === spectrum.length) {
        for (let i = 0; i < spectrum.length; i++) {
          if (this._mfd[i] > spectrum[i]) spectrum[i] = this._mfd[i];
        }
      }
    }
    return { rms, peak, spectrum };
  }

  // ---------------- microphone (goes into the recording, never to the speakers) ----------------
  async startMic() {
    if (this.micGain) return true;
    if (!this.ctx) await this.start();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (e) {
      this.micError = String(e && e.message || e);
      return false;
    }
    const ctx = this.ctx;
    const src = ctx.createMediaStreamSource(this.micStream);
    const g = ctx.createGain();
    g.gain.value = 1.2;
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    const mute = ctx.createGain();
    mute.gain.value = 0;            // analysed and recorded, never played back
    src.connect(g);
    g.connect(an);
    an.connect(mute);
    mute.connect(ctx.destination);
    if (this.recTap) g.connect(this.recTap);
    this.micSrc = src;
    this.micGain = g;
    this.micAnalyser = an;
    this.micMute = mute;
    return true;
  }

  stopMic() {
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) { try { t.stop(); } catch (e) {} }
      this.micStream = null;
    }
    for (const n of [this.micSrc, this.micGain, this.micAnalyser, this.micMute]) {
      if (n) { try { n.disconnect(); } catch (e) {} }
    }
    this.micSrc = null;
    this.micGain = null;
    this.micAnalyser = null;
    this.micMute = null;
  }

  micOn() { return !!this.micGain; }

  // ---------------- recording (real samples -> wav) ----------------
  startRecorder() {
    const ctx = this.ctx;
    if (!ctx || this.recording) return false;
    const node = ctx.createScriptProcessor(4096, 1, 1);
    this.recChunks = [];
    this.recFrames = 0;
    node.onaudioprocess = (e) => {
      if (!this.recording) return;
      const d = e.inputBuffer.getChannelData(0);
      this.recChunks.push(new Float32Array(d));
      this.recFrames += d.length;
    };
    this.recTap = ctx.createGain();
    this.recTap.gain.value = 1;
    this.master.connect(this.recTap);
    this.recTap.connect(node);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute);
    mute.connect(ctx.destination);
    this.recMute = mute;
    this.rec = node;
    this.recording = true;
    if (this.micGain) { try { this.micGain.connect(this.recTap); } catch (e) {} }
    return true;
  }

  recordedSeconds() {
    if (!this.ctx) return 0;
    return this.recFrames / this.ctx.sampleRate;
  }

  stopRecorder() {
    if (!this.recording) return null;
    this.recording = false;
    try { this.rec.disconnect(); } catch (e) {}
    try { this.recTap.disconnect(); } catch (e) {}
    try { this.recMute.disconnect(); } catch (e) {}
    const ctx = this.ctx;
    const total = this.recFrames;
    if (!ctx || !total) return null;
    const data = new Float32Array(total);
    let off = 0;
    for (const c of this.recChunks) {
      const n = Math.min(c.length, total - off);
      data.set(c.subarray(0, n), off);
      off += n;
      if (off >= total) break;
    }
    this.recChunks = [];
    const buffer = ctx.createBuffer(1, total, ctx.sampleRate);
    buffer.copyToChannel(data, 0);
    return { wav: encodeWav(data, ctx.sampleRate), buffer, seconds: total / ctx.sampleRate };
  }

  // ---------------- loop ----------------
  setLoopBuffer(buffer) { this.loopBuf = buffer; }

  setLoop(on) {
    this.stopLoop();
    if (!on || !this.loopBuf || !this.ctx) { this.looping = false; return false; }
    const src = this.ctx.createBufferSource();
    src.buffer = this.loopBuf;
    src.loop = true;
    const g = this.ctx.createGain();
    g.gain.value = 0.85;
    src.connect(g);
    g.connect(this.master);
    src.start();
    this.loopSrc = src;
    this.loopGain = g;
    this.looping = true;
    return true;
  }

  stopLoop() {
    if (this.loopSrc) {
      try { this.loopSrc.stop(); } catch (e) {}
      try { this.loopSrc.disconnect(); } catch (e) {}
      this.loopSrc = null;
    }
    if (this.loopGain) { try { this.loopGain.disconnect(); } catch (e) {} this.loopGain = null; }
    this.looping = false;
  }

  // ------------- offline audio check (for testing) -------------
  async offlineCheck() {
    const sr = 44100;
    const out = {};
    const jobs = [
      ['piano_soft', (ctx, g) => this.synthPiano(ctx, g, 60, 0.3, 0.01)],
      ['piano_hard', (ctx, g) => this.synthPiano(ctx, g, 60, 1.0, 0.01)],
      ['guitar_soft', (ctx, g) => this.synthGuitar(ctx, g, 55, 0.3, 0.01, 0.5)],
      ['guitar_hard', (ctx, g) => this.synthGuitar(ctx, g, 55, 1.0, 0.01, 0.5)],
      ['guitar_mid', (ctx, g) => this.synthGuitar(ctx, g, 55, 1.0, 0.01, 0.0)],
      ['guitar_edge', (ctx, g) => this.synthGuitar(ctx, g, 55, 1.0, 0.01, 1.0)],
      ['drum_center_soft', (ctx, g) => this.synthDrum(ctx, g, 'doum', 0.3, 0.01)],
      ['drum_center_hard', (ctx, g) => this.synthDrum(ctx, g, 'doum', 1.0, 0.01)],
      ['drum_edge_soft', (ctx, g) => this.synthDrum(ctx, g, 'tak', 0.3, 0.01)],
      ['drum_edge_hard', (ctx, g) => this.synthDrum(ctx, g, 'tak', 1.0, 0.01)],
    ];
    for (const [name, fn] of jobs) {
      const ctx = new OfflineAudioContext(1, Math.floor(sr * 1.2), sr);
      const g = ctx.createGain();
      g.connect(ctx.destination);
      fn(ctx, g);
      const buf = await ctx.startRendering();
      const d = buf.getChannelData(0);
      let sum = 0, peak = 0, zc = 0;
      for (let i = 0; i < d.length; i++) {
        sum += d[i] * d[i];
        const a = Math.abs(d[i]);
        if (a > peak) peak = a;
        if (i && ((d[i] >= 0) !== (d[i - 1] >= 0))) zc++;
      }
      out[name] = {
        rms: +Math.sqrt(sum / d.length).toFixed(5),
        peak: +peak.toFixed(4),
        zcr: +(zc / (d.length / sr)).toFixed(0),
      };
    }
    return out;
  }
}

// 16-bit PCM mono wav
function encodeWav(samples, sampleRate) {
  const len = samples.length;
  const buf = new ArrayBuffer(44 + len * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + len * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, len * 2, true);
  let off = 44;
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}
