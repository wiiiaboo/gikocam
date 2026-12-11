"use strict";
// Camera filters (🎨): black & white, noir, sepia, vintage, vignette, warm,
// cool, vivid. Each camera frame is drawn through a small WebGL shader on the
// GPU into a canvas; with a filter on, that canvas is what gets streamed and
// what's shown on screen, so you see exactly what viewers see. Lens switching,
// zoom, BRB and the phone -> PC link all keep working (they use camOut()).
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
    uniform float sat, con, sep, lift, vig, grain, time;
    uniform vec3 tint;
    float rnd(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec3 c = texture2D(t, v).rgb;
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
    for (const u of ["sat", "con", "sep", "lift", "vig", "grain", "time", "tint"]) loc[u] = gl.getUniformLocation(prog, u);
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
    if (name === "none") await stop();
    else if (!start()) { toast("Filters need WebGL, which isn't available here"); name = "none"; store.set("filter", name); }
    else { applyLook(); await swapSender(); }
    renderBar();
  }

  // Called whenever the camera changes (showPreview): mirror like the preview,
  // and switch the saved filter on the first time a camera starts.
  function cameraChanged() {
    const c = $("previewFx");
    c.classList.toggle("mirror", $("preview").classList.contains("mirror"));
    if (name !== "none" && !running) set(name);
  }

  function renderBar() {
    const bar = $("fxBar");
    bar.innerHTML = "";
    for (const [id, L] of Object.entries(FX_LOOKS)) {
      const b = document.createElement("button");
      b.textContent = L.name; b.classList.toggle("sel", id === name);
      b.onclick = () => set(id);
      bar.appendChild(b);
    }
    $("fxBtn").classList.toggle("on", name !== "none");
  }

  $("fxBtn").onclick = () => {
    const open = $("fxBar").hidden;
    $("fxBar").hidden = !open;
    $("cam").classList.toggle("fx-open", open);
    if (open) renderBar();
  };
  renderBar();

  return {
    set, cameraChanged,
    track: () => (running ? track : null),
    canvas: () => (running ? canvas : null),
  };
})();
