"use strict";
// AudioWorklet for the Gikocam Desktop mixer: plays PCM that the page pushes
// in (48 kHz, stereo, interleaved float32) from gikocam-audio.exe. Keeps the
// buffer short so the PC's sound stays close to live.
const RATE = 48000;
const START_AT = Math.round(RATE * 0.03) * 2;   // wait for 30 ms before playing
const TOO_MUCH = Math.round(RATE * 0.15) * 2;   // more than 150 ms queued:
const TRIM_TO = Math.round(RATE * 0.04) * 2;    //   skip ahead to 40 ms

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(RATE * 2);       // 1 s, interleaved
    this.r = 0; this.w = 0; this.n = 0; this.primed = false;
    this.port.onmessage = (e) => this.push(new Float32Array(e.data));
  }
  push(s) {
    const cap = this.buf.length;
    for (let i = 0; i < s.length; i++) { this.buf[this.w] = s[i]; this.w = (this.w + 1) % cap; }
    this.n += s.length;
    if (this.n > cap) { this.r = (this.r + (this.n - cap)) % cap; this.n = cap; }
    if (this.n > TOO_MUCH) { const drop = this.n - TRIM_TO; this.r = (this.r + drop) % cap; this.n = TRIM_TO; }
  }
  process(_inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0], frames = L.length;
    if (!this.primed && this.n >= START_AT) this.primed = true;
    if (!this.primed || this.n < frames * 2) { this.primed = false; L.fill(0); R.fill(0); return true; }
    const cap = this.buf.length;
    for (let i = 0; i < frames; i++) {
      L[i] = this.buf[this.r]; R[i] = this.buf[this.r + 1];
      this.r = (this.r + 2) % cap;
    }
    this.n -= frames * 2;
    return true;
  }
}
registerProcessor("pcm-player", PcmPlayer);
