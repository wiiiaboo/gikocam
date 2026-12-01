"use strict";
// Gikocam Desktop audio mixer. Blends any number of sources into the stream's
// audio track, each with a fader, mute and level meter:
//   - audio inputs (microphones, capture-card audio, virtual cables)
//   - all PC sound except Gikocam
//   - one program, e.g. Spotify (Windows process loopback via gikocam-audio.exe)
//   - the phone's microphone when it's the PC's camera (remote.js)
// The setup is saved and restored next time. The same panel on a phone that
// feeds the PC controls the PC's mixer (remote.js).
// Loaded after app.js and remote.js (uses $, store, DESKTOP, toast, PhoneLink).

// ------------------------------------------------------------------ panel UI
// Draws channels it is given: {id, kind, label, title, state, error, vol, muted}.
// Actions go to `h`: vol(id, volume, final), mute(id, muted), remove(id).
const MixerUI = (() => {
  let bars = new Map(), dragging = false;
  const STATE_TEXT = { starting: "starting…", stopped: "stopped" };

  function render(chans, h) {
    const box = $("mixChannels");
    if (!box || $("mixerPanel").hidden || dragging) return;
    box.innerHTML = "";
    bars = new Map();
    for (const ch of chans) {
      const row = document.createElement("div"); row.className = "mix-ch" + (ch.muted ? " muted" : "");
      const top = document.createElement("div"); top.className = "mix-top";
      const name = document.createElement("span"); name.className = "mix-name"; name.textContent = ch.label;
      if (ch.title) name.title = ch.title;
      const st = document.createElement("small"); st.className = "mix-state";
      st.textContent = ch.state === "missing" ? (ch.kind === "app" ? "not running" : "not connected") : (STATE_TEXT[ch.state] || "");
      if (ch.error) { st.textContent = "error"; st.title = ch.error; }
      const mute = document.createElement("button"); mute.className = "icon small" + (ch.muted ? " off" : "");
      mute.textContent = ch.muted ? "🔇" : "🔊"; mute.title = ch.muted ? "Unmute" : "Mute";
      mute.onclick = () => h.mute(ch.id, !ch.muted);
      const del = document.createElement("button"); del.className = "icon small"; del.textContent = "✕"; del.title = "Remove";
      del.onclick = () => h.remove(ch.id);
      top.append(name, st, mute, del);
      const fader = document.createElement("input");
      fader.type = "range"; fader.min = 0; fader.max = 150; fader.value = Math.round(ch.vol * 100);
      const pct = document.createElement("small"); pct.className = "mix-pct"; pct.textContent = fader.value + "%";
      fader.onpointerdown = () => { dragging = true; };
      fader.oninput = () => { pct.textContent = fader.value + "%"; h.vol(ch.id, fader.value / 100, false); };
      fader.onchange = () => { dragging = false; h.vol(ch.id, fader.value / 100, true); };
      fader.onpointerup = fader.onpointercancel = () => { dragging = false; };
      const meter = document.createElement("span"); meter.className = "meter";
      const bar = document.createElement("i"); meter.appendChild(bar);
      bars.set(ch.id, bar);
      const ctl = document.createElement("div"); ctl.className = "mix-ctl"; ctl.append(fader, pct);
      row.append(top, ctl, meter);
      box.appendChild(row);
    }
    if (!chans.length) box.textContent = "No sources. The stream is silent.";
  }

  // options: [{group, label, src}]
  function fill(options) {
    const sel = $("mixAdd");
    sel.innerHTML = "";
    const first = document.createElement("option"); first.textContent = "+ Add a source…"; first.value = "";
    sel.appendChild(first);
    const groups = new Map();
    for (const o of options) {
      if (!groups.has(o.group)) { const g = document.createElement("optgroup"); g.label = o.group; groups.set(o.group, g); sel.appendChild(g); }
      const el = document.createElement("option"); el.textContent = o.label; el.value = JSON.stringify(o.src);
      groups.get(o.group).appendChild(el);
    }
  }

  // Green, yellow when loud, red when clipping.
  function show(bar, p) {
    bar.style.width = Math.min(100, Math.sqrt(p) * 100) + "%";
    bar.style.background = p >= 0.99 ? "#ff3b30" : p >= 0.7 ? "#ffd60a" : "#4caf50";
  }
  // levels: {channelId: peak}, master: peak
  function levels(byId, master) {
    for (const [id, p] of Object.entries(byId)) { const b = bars.get(id); if (b) show(b, p); }
    if (master !== undefined && master !== null) show($("mixMasterMeter"), master);
  }

  return { render, fill, levels };
})();

// ------------------------------------------------------------------ the mixer (desktop)
const Mixer = (() => {
  if (!DESKTOP || !window.gikocamDesktop.audio) return null;
  const A = window.gikocamDesktop.audio;
  const SKIP_APPS = /^(svchost|audiodg|gikocam|electron)$/i;
  const KINDS = new Set(["device", "system", "app", "phone"]);
  let ctx = null, master = null, dest = null, masterMeter = null, seq = 0;
  const chans = []; // {id, src, label, vol, muted, gain, meter, input, node, stream, captureId, pid, state, error, tail}

  // ---- native PCM from the helper
  A.onData((captureId, chunk) => {
    const ch = chans.find(c => c.captureId === captureId);
    if (!ch || !ch.node) return;
    // Chunks can split a sample; only pass whole stereo frames (8 bytes).
    let bytes = chunk;
    if (ch.tail && ch.tail.length) { bytes = new Uint8Array(ch.tail.length + chunk.length); bytes.set(ch.tail); bytes.set(chunk, ch.tail.length); }
    const whole = bytes.length - (bytes.length % 8);
    ch.tail = bytes.slice(whole);
    if (!whole) return;
    const out = bytes.slice(0, whole).buffer;
    ch.node.port.postMessage(out, [out]);
    if (ch.state !== "on") { ch.state = "on"; render(); }
  });
  A.onEnd((captureId, code, msg) => {
    const ch = chans.find(c => c.captureId === captureId);
    if (!ch) return;
    ch.captureId = null; ch.state = "stopped";
    if (msg && !/capturing/.test(msg)) ch.error = msg.replace(/^error:\s*/, "");
    render();
  });

  const pretty = (name) => name.replace(/[_-]+/g, " ").replace(/\b\w/g, c => c.toUpperCase());
  function labelFor(src) {
    if (src.kind === "phone") return "📱 Phone microphone";
    if (src.kind === "system") return "All PC sound";
    if (src.kind === "app") return pretty(src.name);
    return src.label || "Default microphone";
  }

  // ---- connect / disconnect a channel's source
  async function connect(ch) {
    const src = ch.src;
    ch.error = null;
    if (src.kind === "phone") {
      const stream = PhoneLink && PhoneLink.audioStream();
      if (!stream) { ch.state = "missing"; return; }
      ch.input = ctx.createMediaStreamSource(stream);
      ch.input.connect(ch.gain);
      ch.state = "on";
      return;
    }
    if (src.kind === "device") {
      let deviceId = null;
      if (src.label) {
        const d = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && d.label === src.label);
        if (!d) { ch.state = "missing"; return; }
        deviceId = d.deviceId;
      }
      // Raw sound: no echo cancelling, noise suppression or auto gain (they ruin music).
      ch.stream = await navigator.mediaDevices.getUserMedia({ audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 },
      } });
      ch.input = ctx.createMediaStreamSource(ch.stream);
      ch.input.connect(ch.gain);
      if (!src.label) ch.label = "Default microphone (" + ch.stream.getAudioTracks()[0].label.replace(/^Default - /, "") + ")";
      ch.state = "on";
      return;
    }
    // Native capture
    let target;
    if (src.kind === "system") target = { allExceptGikocam: true };
    else {
      const apps = await A.list();
      if (!Array.isArray(apps)) { ch.state = "stopped"; ch.error = apps && apps.error; return; }
      const same = apps.filter(a => a.name.toLowerCase() === src.name.toLowerCase());
      if (!same.length) { ch.state = "missing"; return; }
      ch.pid = (same.find(a => a.active) || same[0]).root;
      target = { pid: ch.pid };
    }
    ch.node = ch.node || new AudioWorkletNode(ctx, "pcm-player", { numberOfInputs: 0, outputChannelCount: [2] });
    ch.node.connect(ch.gain);
    ch.captureId = ch.id + "-" + (++seq); ch.tail = null;
    ch.state = "starting";
    if (!(await A.start(ch.captureId, target))) { ch.captureId = null; ch.state = "stopped"; ch.error = "could not start capture"; }
  }

  function disconnect(ch) {
    if (ch.captureId) { A.stop(ch.captureId); ch.captureId = null; }
    if (ch.stream) { ch.stream.getTracks().forEach(t => t.stop()); ch.stream = null; }
    if (ch.input) { ch.input.disconnect(); ch.input = null; }
    if (ch.node) { ch.node.disconnect(); ch.node = null; }
  }

  function applyGain(ch) { ch.gain.gain.setTargetAtTime(ch.muted ? 0 : ch.vol, ctx.currentTime, 0.02); }
  // Saved by program name only (window titles change and can be private).
  const persist = () => store.set("mixer", chans.map(c => ({
    src: c.src.kind === "app" ? { kind: "app", name: c.src.name } : c.src, vol: c.vol, muted: c.muted,
  })));

  async function add(src, vol = 1, muted = false, save = true) {
    const ch = { id: "ch" + (++seq), src, label: labelFor(src), vol, muted, state: "starting" };
    ch.gain = ctx.createGain();
    ch.meter = ctx.createAnalyser(); ch.meter.fftSize = 512;
    ch.gain.connect(master); ch.gain.connect(ch.meter);
    applyGain(ch);
    chans.push(ch);
    render();
    try { await connect(ch); } catch (e) { ch.state = "stopped"; ch.error = e.message; }
    if (save) persist();
    render();
    return ch;
  }

  function remove(ch) {
    disconnect(ch);
    ch.gain.disconnect();
    chans.splice(chans.indexOf(ch), 1);
    persist(); render();
  }

  // Reconnect sources that went away: a program restarted, a device was plugged back in.
  async function watch() {
    for (const ch of chans) {
      if (ch.busy) continue;
      ch.busy = true;
      try {
        if (ch.src.kind === "app") {
          const apps = await A.list();
          if (!Array.isArray(apps)) continue;
          const same = apps.filter(a => a.name.toLowerCase() === ch.src.name.toLowerCase());
          const root = same.length ? (same.find(a => a.active) || same[0]).root : null;
          if (root === null) { if (ch.state !== "missing") { disconnect(ch); ch.state = "missing"; render(); } }
          else if (ch.state === "missing" || ch.state === "stopped" || root !== ch.pid) { disconnect(ch); await connect(ch); render(); }
        } else if (ch.state === "missing" || ch.state === "stopped") {
          disconnect(ch); await connect(ch); render();
        }
      } catch {} finally { ch.busy = false; }
    }
  }

  async function start() {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
    await ctx.audioWorklet.addModule("pcm-worklet.js");
    master = ctx.createGain();
    dest = ctx.createMediaStreamDestination();
    masterMeter = ctx.createAnalyser(); masterMeter.fftSize = 512;
    master.connect(dest); master.connect(masterMeter);
    const saved = store.get("mixer", null) || [{ src: { kind: "device", label: "" }, vol: 1, muted: false }];
    for (const c of saved) await add(c.src, c.vol, c.muted, false);
    persist();
    if (ctx.state !== "running") await ctx.resume().catch(() => {});
    setInterval(watch, 5000);
    navigator.mediaDevices.addEventListener("devicechange", () => setTimeout(watch, 500));
    return dest.stream.getAudioTracks()[0];
  }

  // ---- state and actions, used by this panel and by the phone (PhoneLink)
  const view = () => chans.map(c => ({
    id: c.id, kind: c.src.kind, label: c.label, title: c.src.kind === "app" ? c.src.title || "" : "",
    state: c.state, error: c.error || null, vol: c.vol, muted: c.muted,
  }));
  const byId = (id) => chans.find(c => c.id === id);
  const actions = {
    vol(id, v, final) {
      const ch = byId(id); if (!ch) return;
      ch.vol = Math.max(0, Math.min(1.5, Number(v) || 0)); applyGain(ch);
      if (final) { persist(); render(); }
    },
    mute(id, m) { const ch = byId(id); if (!ch) return; ch.muted = !!m; applyGain(ch); persist(); render(); },
    remove(id) { const ch = byId(id); if (ch) remove(ch); },
    async add(src) {
      if (!ctx || !src || !KINDS.has(src.kind)) return;
      src = src.kind === "app" ? { kind: "app", name: String(src.name || ""), title: String(src.title || "") }
        : src.kind === "device" ? { kind: "device", label: String(src.label || "") } : { kind: src.kind };
      if (src.kind === "app" && !src.name) return;
      if (chans.some(c => c.src.kind === src.kind && (src.kind === "app" ? c.src.name === src.name
        : src.kind === "device" ? c.src.label === src.label : true))) return toast("Already in the mixer");
      await add(src);
    },
  };

  async function options() {
    const out = [];
    const o = (group, label, src) => out.push({ group, label, src });
    o("Audio inputs", "Default microphone", { kind: "device", label: "" });
    if (PhoneLink) o("Audio inputs", "📱 Phone microphone", { kind: "phone" });
    for (const d of await navigator.mediaDevices.enumerateDevices()) {
      if (d.kind !== "audioinput" || /^(Default|Communications) - /.test(d.label) || !d.label) continue;
      o("Audio inputs", d.label, { kind: "device", label: d.label });
    }
    o("PC sound", "All PC sound (except Gikocam)", { kind: "system" });
    const apps = await A.list();
    if (Array.isArray(apps)) {
      const named = new Map();
      for (const a of apps) if (!SKIP_APPS.test(a.name) && (!named.has(a.name) || a.active)) named.set(a.name, a);
      for (const a of [...named.values()].sort((x, y) => x.name.localeCompare(y.name)))
        o("PC sound", pretty(a.name) + (a.title ? " — " + a.title.slice(0, 40) : ""), { kind: "app", name: a.name, title: a.title });
    }
    return out;
  }

  const samples = new Float32Array(512);
  const peak = (an) => { an.getFloatTimeDomainData(samples); let p = 0; for (const v of samples) p = Math.max(p, Math.abs(v)); return p; };
  function levels() {
    const out = {};
    for (const c of chans) out[c.id] = +peak(c.meter).toFixed(3);
    return { levels: out, master: masterMeter ? +peak(masterMeter).toFixed(3) : 0 };
  }

  // Redraw here, and tell the phone.
  function render() {
    MixerUI.render(view(), actions);
    if (PhoneLink) PhoneLink.mixerChanged();
  }

  // Level meters, only while the panel is open.
  function meters() {
    if ($("mixerPanel").hidden) return;
    const l = levels();
    MixerUI.levels(l.levels, l.master);
    requestAnimationFrame(meters);
  }

  $("mixBtn").hidden = false;
  $("mixBtn").onclick = async () => {
    $("mixerPanel").hidden = false;
    render(); requestAnimationFrame(meters);
    MixerUI.fill(await options());
  };
  $("mixAdd").onchange = async (e) => {
    const v = e.target.value; e.target.value = "";
    if (v) await actions.add(JSON.parse(v));
  };

  // The phone connected (or reconnected): (re)attach its microphone. The first
  // time, add it to the mixer by itself; after that it's the user's call.
  async function phoneChanged() {
    if (!ctx) return;
    const ch = chans.find(c => c.src.kind === "phone");
    if (ch) { disconnect(ch); await connect(ch).catch(() => {}); render(); return; }
    if (!store.get("mixerPhoneAdded", false)) { store.set("mixerPhoneAdded", true); await add({ kind: "phone" }); }
  }

  return { start, list: () => chans, phoneChanged, view, actions, options, levels };
})();
