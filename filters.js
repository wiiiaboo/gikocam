"use strict";
// Camera filters (🎨): black & white, noir, sepia, vintage, vignette, warm,
// cool, vivid. Each camera frame is drawn through a small WebGL shader on the
// GPU into a canvas; with a filter on, that canvas is what gets streamed and
// what's shown on screen, so you see exactly what viewers see. Lens switching,
// zoom, BRB and the phone -> PC link all keep working (they use camOut()).
// Steady (test): video stabilization in the same pipeline. Each frame is
// shrunk to a tiny grey copy, compared with the previous one to find how far
// the picture jumped (median of a grid of blocks, so a person walking through
// doesn't count), and the output is cropped ~7% and shifted the other way to
// cancel the shake while following deliberate pans.
// Loaded after app.js (uses $, S, store, toast, videoSender).

const FX_LOOKS = {
  none:     { name: "Normal" },
  bw:       { name: "B&W",      sat: 0,    con: 1.25, vig: 0.35, grain: 0.035 },
  noir:     { name: "Noir",     sat: 0,    con: 1.45, lift: -0.12, vig: 0.75, grain: 0.05 },
  sepia:    { name: "Sepia",    sat: 0.3,  sep: 1,    con: 1.12, lift: -0.04, vig: 0.45, grain: 0.03 },
  vintage:  { name: "Vintage",  sat: 0.65, con: 0.9,  lift: 0.08, tint: [1.08, 1.0, 0.86], vig: 0.45, grain: 0.04 },
  vignette: { name: "Vignette", vig: 0.6 },
  warm:     { name: "Warm",     sat: 1.1,  tint: [1.08, 1.0, 0.9] },
  cool:     { name: "Cool",     tint: [0.92, 1.0, 1.1] },
  vivid:    { name: "Vivid",    sat: 1.4,  con: 1.1 },
};

const Fx = (() => {
  const VERT = `
    attribute vec2 p;
    varying vec2 v;
    void main() { v = vec2((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;
  const FRAG = `
    precision mediump float;
    varying vec2 v;
    uniform sampler2D t;
    uniform float sat, con, sep, lift, vig, grain, time, scale;
    uniform vec3 tint;
    uniform vec2 off;
    float rnd(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec3 c = texture2D(t, (v - 0.5) * scale + 0.5 + off).rgb;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, sat);
      vec3 s = vec3(dot(c, vec3(0.393, 0.769, 0.189)), dot(c, vec3(0.349, 0.686, 0.168)), dot(c, vec3(0.272, 0.534, 0.131)));
      c = mix(c, s * 0.8, sep);   // sepia tone, without brightening
      c = (c - 0.5) * con + 0.5;
      c *= tint;
      c = lift + c * (1.0 - lift);
      float d = length((v - 0.5) * 2.0);
      c *= 1.0 - vig * smoothstep(0.45, 1.45, d);
      c += (rnd(v * 1024.0 + time) - 0.5) * grain;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }`;

  let name = store.get("filter", "none");
  if (!FX_LOOKS[name]) name = "none";
  let steady = store.get("steady", false);
  const active = () => name !== "none" || steady;
  let canvas = null, gl = null, loc = {}, track = null, running = false, lastDraw = 0, watchdog = null;

  function setup() {
    canvas = $("previewFx");
    gl = canvas.getContext("webgl", { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
    if (!gl) return false;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl = null; return false; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const [k, val] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
                            [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, k, val);
    for (const u of ["sat", "con", "sep", "lift", "vig", "grain", "time", "tint", "scale", "off"]) loc[u] = gl.getUniformLocation(prog, u);
    return true;
  }

  function applyLook() {
    const L = FX_LOOKS[name];
    gl.uniform1f(loc.sat, L.sat ?? 1); gl.uniform1f(loc.con, L.con ?? 1); gl.uniform1f(loc.sep, L.sep ?? 0);
    gl.uniform1f(loc.lift, L.lift ?? 0); gl.uniform1f(loc.vig, L.vig ?? 0); gl.uniform1f(loc.grain, L.grain ?? 0);
    gl.uniform3fv(loc.tint, L.tint || [1, 1, 1]);
  }

  // One frame: camera picture -> shader -> canvas (which the stream captures).
  function draw() {
    if (!running) return;
    const vid = $("preview");
    if (vid.readyState < 2 || !vid.videoWidth) return;
    if (canvas.width !== vid.videoWidth || canvas.height !== vid.videoHeight) {
      canvas.width = vid.videoWidth; canvas.height = vid.videoHeight;   // lens switch can flip portrait/landscape
      gl.viewport(0, 0, canvas.width, canvas.height);
    }
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, vid); } catch { return; }
    const o = steady ? Stab.update(vid) : null;
    gl.uniform1f(loc.scale, o ? Stab.CROP : 1);
    gl.uniform2f(loc.off, o ? o[0] : 0, o ? o[1] : 0);
    gl.uniform1f(loc.time, (performance.now() % 10000) / 10000);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    lastDraw = performance.now();
  }
  function onFrame() {
    if (!running) return;
    draw();
    const vid = $("preview");
    if (vid.requestVideoFrameCallback) vid.requestVideoFrameCallback(onFrame); else requestAnimationFrame(onFrame);
  }

  async function swapSender() {
    const snd = videoSender();
    if (snd && !S.brb) await snd.replaceTrack(camOut()).catch(() => {});
  }

  function start() {
    if (running) return true;
    if (!gl && !setup()) return false;
    running = true;
    canvas.hidden = false;
    $("preview").classList.add("under-fx");
    draw();
    track = canvas.captureStream(30).getVideoTracks()[0];
    onFrame();
    // Frame callbacks can pause (hidden window, new camera): keep drawing anyway.
    watchdog = setInterval(() => { if (performance.now() - lastDraw > 80) draw(); }, 50);
    return true;
  }

  async function stop() {
    running = false;
    clearInterval(watchdog); watchdog = null;
    if (canvas) canvas.hidden = true;
    $("preview").classList.remove("under-fx");
    const old = track; track = null;
    await swapSender();
    if (old) old.stop();
  }

  async function set(n) {
    name = FX_LOOKS[n] ? n : "none";
    store.set("filter", name);
    await refresh();
  }
  async function setSteady(on) {
    steady = !!on;
    store.set("steady", steady);
    Stab.reset();
    await refresh();
  }
  async function refresh() {
    if (!active()) await stop();
    else if (!start()) { toast("Filters need WebGL, which isn't available here"); name = "none"; steady = false; store.set("filter", name); store.set("steady", false); }
    else { applyLook(); await swapSender(); }
    renderBar();
  }

  // Called whenever the camera changes (showPreview): mirror like the preview,
  // and switch the saved filter on the first time a camera starts.
  function cameraChanged() {
    const c = $("previewFx");
    c.classList.toggle("mirror", $("preview").classList.contains("mirror"));
    Stab.reset();
    if (active() && !running) refresh();
  }

  function renderBar() {
    const bar = $("fxBar");
    bar.innerHTML = "";
    const st = document.createElement("button");
    st.textContent = "✋ Steady"; st.className = "steady"; st.classList.toggle("sel", steady);
    st.onclick = () => setSteady(!steady);
    bar.appendChild(st);
    for (const [id, L] of Object.entries(FX_LOOKS)) {
      const b = document.createElement("button");
      b.textContent = L.name; b.classList.toggle("sel", id === name);
      b.onclick = () => set(id);
      bar.appendChild(b);
    }
    $("fxBtn").classList.toggle("on", active());
  }

  $("fxBtn").onclick = () => {
    const open = $("fxBar").hidden;
    $("fxBar").hidden = !open;
    $("cam").classList.toggle("fx-open", open);
    if (open) renderBar();
  };
  renderBar();

  return {
    set, setSteady, cameraChanged, stabInfo: () => (steady && running ? Stab.info() : null),
    track: () => (running ? track : null),
    canvas: () => (running ? canvas : null),
  };
})();

// ---- Steady: motion estimate from the picture itself (works on any camera,
// no motion-sensor permission, nothing to calibrate per lens or zoom).
const Stab = (() => {
  const CROP = 0.86;              // output shows the middle 86%: 7% spare each side
  const MAX = (1 - CROP) / 2;     // largest shift, in picture widths/heights
  const AW = 128;                 // analysis copy width (px)
  const R = 10;                   // search range per frame, analysis px
  const B = 12;                   // block size
  let cv = null, cx = null, prev = null, aw = 0, ah = 0;
  const cost = new Float64Array((2 * R + 1) * (2 * R + 1));
  let path = [0, 0], smooth = [0, 0], vel = [0, 0], corr = [0, 0], last = null, lastMs = 0;

  function reset() { prev = null; path = [0, 0]; smooth = [0, 0]; vel = [0, 0]; corr = [0, 0]; last = null; }

  function grab(vid) {
    const h = Math.max(32, Math.round(AW * vid.videoHeight / vid.videoWidth));
    if (!cv) { cv = document.createElement("canvas"); cx = cv.getContext("2d"); }
    if (cv.width !== AW || cv.height !== h) { cv.width = AW; cv.height = h; prev = null; }
    aw = AW; ah = h;
    cx.drawImage(vid, 0, 0, aw, ah);
    const d = cx.getImageData(0, 0, aw, ah).data, g = new Uint8Array(aw * ah);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    return g;
  }

  // Sum of differences for one block at offset (dx, dy).
  function sad(a, b, x0, y0, dx, dy) {
    let s = 0;
    for (let y = 0; y < B; y++) {
      let ia = (y0 + y) * aw + x0, ib = (y0 + y + dy) * aw + x0 + dx;
      for (let x = 0; x < B; x++) { const v = a[ia++] - b[ib++]; s += v < 0 ? -v : v; }
    }
    return s;
  }
  // Sub-pixel minimum from three neighbouring costs.
  const parab = (l, c, r) => { const d = l - 2 * c + r; return d > 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / d)) : 0; };

  // How far the picture moved between the two copies (analysis px), or null.
  function motion(a, b) {
    const xs = [], ys = [];
    const cols = 4, rows = Math.min(6, Math.max(3, Math.round(4 * ah / aw)));
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x0 = Math.round(R + (aw - 2 * R - B) * (c + 0.5) / cols - B / 2 + B / 2);
      const y0 = Math.round(R + (ah - 2 * R - B) * (r + 0.5) / rows - B / 2 + B / 2);
      if (x0 - R < 0 || y0 - R < 0 || x0 + B + R > aw || y0 + B + R > ah) continue;
      // Skip flat blocks (sky, walls): no detail to lock onto.
      let mn = 255, mx = 0;
      for (let y = 0; y < B; y += 2) for (let x = 0; x < B; x += 2) { const v = a[(y0 + y) * aw + x0 + x]; if (v < mn) mn = v; if (v > mx) mx = v; }
      if (mx - mn < 24) continue;
      // Coarse search on every other offset, then the 3x3 around the best.
      let best = Infinity, bx = 0, by = 0;
      cost.fill(-1);
      const at = (dx, dy) => {
        const k = (dy + R) * (2 * R + 1) + dx + R;
        if (cost[k] < 0) cost[k] = sad(a, b, x0, y0, dx, dy);
        return cost[k];
      };
      for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
        const s = at(dx, dy); if (s < best) { best = s; bx = dx; by = dy; }
      }
      const cx0 = bx, cy0 = by;
      for (let dy = Math.max(-R, cy0 - 1); dy <= Math.min(R, cy0 + 1); dy++)
        for (let dx = Math.max(-R, cx0 - 1); dx <= Math.min(R, cx0 + 1); dx++) {
          const s = at(dx, dy); if (s < best) { best = s; bx = dx; by = dy; }
        }
      if (best > B * B * 28) continue;    // no good match (blur, something moved through)
      let fx = bx, fy = by;
      if (bx > -R && bx < R) fx += parab(at(bx - 1, by), best, at(bx + 1, by));
      if (by > -R && by < R) fy += parab(at(bx, by - 1), best, at(bx, by + 1));
      xs.push(fx); ys.push(fy);
    }
    if (xs.length < 4) return null;
    const med = v => { v.sort((p, q) => p - q); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
    return [med(xs), med(ys)];
  }

  // Per frame: returns the texture shift [x, y] (fractions of the picture).
  function update(vid) {
    const now = performance.now();
    if (now - lastMs < 8 && last) return corr;   // same frame drawn twice (watchdog)
    lastMs = now;
    const g = grab(vid);
    let m = prev ? motion(prev, g) : null;
    prev = g;
    // m = how the scene moved in the picture; the camera moved the other way.
    const step = m ? [m[0] / aw, m[1] / ah] : [0, 0];
    path[0] += step[0]; path[1] += step[1];
    last = m;
    for (let i = 0; i < 2; i++) {
      // The smoothed path moves at the average speed of the last second or so
      // (a deliberate pan), then eases towards the real path; faster near the
      // edge of the spare margin so it never slams into it.
      vel[i] += (step[i] - vel[i]) * 0.08;
      smooth[i] += vel[i];
      const d = path[i] - smooth[i], e = Math.min(1, Math.abs(d) / MAX);
      smooth[i] += d * (0.04 + 0.4 * e * e * e);
      if (path[i] - smooth[i] > MAX) smooth[i] = path[i] - MAX;
      if (path[i] - smooth[i] < -MAX) smooth[i] = path[i] + MAX;
      // Content moved +d: sample further along +d to hold it still.
      corr[i] = path[i] - smooth[i];
    }
    // Keep numbers small over a long stream (only the difference matters).
    for (let i = 0; i < 2; i++) if (Math.abs(smooth[i]) > 10) { path[i] -= smooth[i]; smooth[i] = 0; }
    return corr;
  }

  function info() {
    return `steady  shift ${(corr[0] * 100).toFixed(1)}%, ${(corr[1] * 100).toFixed(1)}%  ` +
           (last ? `motion ${last[0].toFixed(1)}, ${last[1].toFixed(1)} px` : "no lock");
  }
  return { CROP, update, reset, info };
})();
