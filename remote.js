"use strict";
// Phone as a remote camera for Gikocam Desktop.
//
// Phone ("📱 Send to my PC" on the login screen): sends its camera and mic to
// the PC over WebRTC (directly, or through the TURN server on the VPS when the
// networks won't allow that), plus a control channel. The PC holds the
// gikopoipoi session and the stream; on the phone, chat, the room view, moving,
// Go live, ☕ and the PC's audio mixer (🎚️) all work through the PC. Lens
// switching and zoom stay on the phone.
//
// Desktop: the phone shows up as a camera ("📱 Phone") and a mixer source. If
// the phone drops off while live, the PC fades to the BRB picture itself and
// back when the phone returns, so viewers never see the stream restart.
//
// Signalling goes through the relay (cam-host / cam-join / cam-signal). Loaded
// after app.js.

async function getIce() {
  try { const r = await request({ t: "turn" }, ["turn"]); return { iceServers: r.iceServers }; }
  catch { return ICE; }
}

// ================================================================== phone side
const Remote = (() => {
  let dc = null, iceCfg = null, retryTimer = null, answerTimer = null, linkedOnce = false;
  let chain = Promise.resolve();

  function ctl(msg) { if (dc && dc.readyState === "open") dc.send(JSON.stringify(msg)); }

  // The PC's audio mixer, shown and controlled here.
  let mixState = [], volTimer = null, volPending = null;
  const mixActions = {
    vol(id, vol, final) {
      // Faders send at most ~15 updates a second, plus the final value.
      volPending = { t: "mix-vol", id, vol, final };
      if (final) { clearTimeout(volTimer); volTimer = null; ctl(volPending); volPending = null; return; }
      if (!volTimer) volTimer = setTimeout(() => { volTimer = null; if (volPending) { ctl(volPending); volPending = null; } }, 66);
    },
    mute(id, muted) { ctl({ t: "mix-mute", id, muted }); },
    remove(id) { ctl({ t: "mix-remove", id }); },
  };
  function openMixer() {
    $("mixerPanel").hidden = false;
    MixerUI.render(mixState, mixActions);
    ctl({ t: "mix-get" });
    ctl({ t: "mix-levels", on: true });
  }

  async function start() {
    iceCfg = await getIce();
    const r = await request({ t: "cam-join" }, ["cam-joined"]);
    if (!r.host) throw new Error("Gikocam Desktop isn't running on your PC (or isn't logged in yet).");
    S.remote = true;
    S.loggedIn = true; // keeps the relay connection coming back if it drops
    $("mixBtn").hidden = false;
    connect();
  }

  function retry(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (S.remote) connect(); }, ms);
  }

  async function connect() {
    clearTimeout(retryTimer); clearTimeout(answerTimer);
    if (S.pc) { S.pc.close(); S.pc = null; }
    const pc = new RTCPeerConnection(iceCfg);
    S.pc = pc; setStatus();
    dc = pc.createDataChannel("ctl");
    dc.onopen = () => ctl({ t: "hello-phone" });
    dc.onmessage = (e) => { try { onCtl(JSON.parse(e.data)); } catch {} };
    pc.onicecandidate = (e) => { if (e.candidate) send({ t: "cam-signal", data: { candidate: e.candidate.toJSON() } }); };
    pc.onconnectionstatechange = () => {
      if (S.pc !== pc) return;
      const st = pc.connectionState;
      if (st === "connected") {
        S.peerRetry = 0; applyBitrate();
        if (!linkedOnce) { linkedOnce = true; sysMsg("Connected to your PC"); }
      } else if (st === "failed") retry(1000);
      else if (st === "disconnected") retry(6000); // often recovers by itself
      setStatus();
    };
    const ms = new MediaStream([BRB.track() || camOut(), S.audioTrack].filter(Boolean));
    for (const t of ms.getTracks()) pc.addTrack(t, ms);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ t: "cam-signal", data: { sdp: { type: offer.type, sdp: pc.localDescription.sdp } } });
    // No answer (PC restarting, relay down): try again.
    answerTimer = setTimeout(() => { if (S.pc === pc && pc.signalingState !== "stable") connect(); }, 10000);
  }

  async function handleSignal(m) {
    const pc = S.pc;
    if (!pc || m.from !== "host") return;
    if (m.data.sdp && m.data.sdp.type === "answer" && pc.signalingState === "have-local-offer") await pc.setRemoteDescription(m.data.sdp);
    else if (m.data.candidate) await pc.addIceCandidate(m.data.candidate).catch(() => {});
  }
  function onSignal(m) { chain = chain.then(() => handleSignal(m)).catch(() => {}); }

  function onCtl(m) {
    if (m.t === "relay") return onRelayMessage(m.msg);
    if (m.t === "mix") { mixState = m.channels || []; return MixerUI.render(mixState, mixActions); }
    if (m.t === "mix-options") return MixerUI.fill(m.options || []);
    if (m.t === "mix-levels") {
      if ($("mixerPanel").hidden) return ctl({ t: "mix-levels", on: false });
      return MixerUI.levels(m.levels || {}, m.master);
    }
    if (m.t === "hello") { S.userId = m.userId; applyRoomState(m.room); }
    if (m.t === "hello" || m.t === "status") {
      S.wantLive = !!m.live; S.pcStream = m.stream;
      setStatus();
    }
  }

  // After the relay restarts: tell it again that we're here (the link itself keeps going).
  async function rejoin() {
    await request({ t: "cam-join" }, ["cam-joined"]);
    if (!S.pc || S.pc.connectionState !== "connected") connect();
  }

  return { start, ctl, onSignal, rejoin, openMixer, linked: () => !!(S.pc && S.pc.connectionState === "connected") };
})();

// Login screen: offer "Send to my PC" while Gikocam Desktop is waiting.
if (!DESKTOP) {
  setInterval(async () => {
    if ($("login").hidden || pending) return;
    if (!S.ws || S.ws.readyState !== 1) { try { await connectRelay(); } catch { return; } }
    send({ t: "cam-peek" });
  }, 4000);
}
if (!DESKTOP) {
  $("mixBtn").onclick = () => { if (S.remote) Remote.openMixer(); };
  $("mixAdd").onchange = (e) => {
    const v = e.target.value; e.target.value = "";
    if (v && S.remote) Remote.ctl({ t: "mix-add", src: JSON.parse(v) });
  };
}
$("remoteBtn").onclick = async () => {
  const err = $("loginError"); err.hidden = true;
  const btn = $("remoteBtn"), label = btn.textContent;
  btn.disabled = true; btn.textContent = "Starting camera…";
  try {
    await startCamera();            // inside the tap, so iOS allows camera + mic
    // The PC mixes the phone's mic in, so it's sent from the start of the link.
    await ensureMic().catch(e => toast("Microphone unavailable: " + e.message, 5000));
    btn.textContent = "Connecting to your PC…";
    if (!S.ws || S.ws.readyState !== 1) await connectRelay();
    await Remote.start();
    $("login").hidden = true; $("cam").hidden = false;
    acquireWakeLock();
    sysMsg("Sending your camera to your PC…");
    setStatus();
  } catch (e) {
    S.remote = false; S.loggedIn = false;
    err.textContent = e.message || String(e); err.hidden = false;
    stopCamera();
  }
  btn.disabled = false; btn.textContent = label;
};

// ================================================================== desktop side
const PhoneLink = (() => {
  if (!DESKTOP) return null;
  const ALLOWED = new Set(["user-msg", "user-move", "user-change-room", "user-bubble-position"]);
  let pc = null, dc = null, peer = null, iceCfg = null, chain = Promise.resolve();
  let video = null, audio = null, audioEl = null, lastStatus = "";
  let mixTimer = null, levelTimer = null;
  const phoneTracks = new WeakSet();

  function ctl(msg) { if (dc && dc.readyState === "open") dc.send(JSON.stringify(msg)); }
  const linked = () => !!(pc && pc.connectionState === "connected");

  // Called once logged in (and after the relay reconnects).
  function host() { send({ t: "cam-host" }); }

  function onRelay(m) {
    if (m.t === "cam-join") { peer = m.from; return; }
    if (m.t === "cam-host-replaced") { toast("Another Gikocam Desktop is now receiving the phone", 5000); return; }
    if (m.t === "cam-signal") chain = chain.then(() => onSignal(m)).catch((e) => console.warn("phone link", e));
  }

  async function onSignal(m) {
    const data = m.data || {};
    if (data.sdp && data.sdp.type === "offer") {
      peer = m.from;
      iceCfg = iceCfg || await getIce();
      if (pc) pc.close();
      const me = pc = new RTCPeerConnection(iceCfg);
      dc = null;
      me.onicecandidate = (e) => { if (e.candidate) send({ t: "cam-signal", to: peer, data: { candidate: e.candidate.toJSON() } }); };
      me.ontrack = (e) => onTrack(e);
      me.ondatachannel = (e) => {
        dc = e.channel;
        dc.onmessage = (ev) => { try { onCtl(JSON.parse(ev.data)); } catch {} };
        dc.onopen = hello;
      };
      me.onconnectionstatechange = () => {
        if (pc !== me) return;
        if (me.connectionState === "connected") sysMsg("📱 Phone connected");
        else if (me.connectionState === "failed" || me.connectionState === "closed") { if (usingPhone()) phoneLost(); }
        renderLenses();
      };
      await me.setRemoteDescription(data.sdp);
      const answer = await me.createAnswer();
      await me.setLocalDescription(answer);
      send({ t: "cam-signal", to: peer, data: { sdp: { type: answer.type, sdp: me.localDescription.sdp } } });
    } else if (data.candidate && pc && m.from === peer) {
      await pc.addIceCandidate(data.candidate).catch(() => {});
    }
  }

  function onTrack(e) {
    phoneTracks.add(e.track);
    if (e.track.kind === "video") {
      video = e.track;
      // The phone just connected: put it on air (and remember it as the camera).
      useCamera().catch((err) => toast("Phone camera: " + err.message));
    } else {
      audio = new MediaStream([e.track]);
      // Chrome only feeds remote audio into Web Audio while it's also playing in an element.
      if (!audioEl) { audioEl = new Audio(); audioEl.muted = true; }
      audioEl.srcObject = audio; audioEl.play().catch(() => {});
      if (Mixer) Mixer.phoneChanged();
    }
  }

  async function useCamera() {
    if (!video || video.readyState !== "live") { toast("The phone isn't connected"); return; }
    const old = S.videoTrack;
    const sender = videoSender();
    if (sender && !S.brb && !Fx.track()) await sender.replaceTrack(video);
    if (old && old !== video && !phoneTracks.has(old)) old.stop();
    S.videoTrack = video; S.fixedLensId = "phone"; store.set("desktopCamera", "phone");
    showPreview();
  }

  const usingPhone = () => !!(S.videoTrack && phoneTracks.has(S.videoTrack));
  function phoneLost() { if (S.wantLive && !S.brb) BRB.enter("camera"); }

  // The link can stall without closing (signal gone): watch the frames.
  let lastFrames = -1, stalledSince = 0;
  setInterval(async () => {
    if (!pc || !usingPhone()) { lastFrames = -1; return; }
    let frames = null;
    try {
      (await pc.getStats()).forEach((r) => { if (r.type === "inbound-rtp" && r.kind === "video") frames = r.framesDecoded; });
    } catch { return; }
    if (frames === null) return;
    const moving = frames !== lastFrames;
    lastFrames = frames;
    if (moving) {
      stalledSince = 0;
      if (S.brb && S.brb.reason === "camera") BRB.exit();
    } else {
      stalledSince = stalledSince || Date.now();
      if (Date.now() - stalledSince > 2000) phoneLost();
    }
  }, 1000);

  function hello() {
    ctl({ t: "hello", userId: S.userId, room: S.room, live: S.wantLive, stream: S.streamState });
    lastStatus = "";
    status();
  }

  function status() {
    const s = JSON.stringify({ live: S.wantLive, stream: S.streamState });
    if (s === lastStatus) return;
    lastStatus = s;
    ctl({ t: "status", live: S.wantLive, stream: S.streamState });
  }

  // Mixer changes go to the phone (batched).
  function mixerChanged() {
    if (!linked() || !Mixer || mixTimer) return;
    mixTimer = setTimeout(() => { mixTimer = null; ctl({ t: "mix", channels: Mixer.view() }); }, 100);
  }

  function onCtl(m) {
    if (m.t === "hello-phone") return hello();
    if (m.t.startsWith("mix") && Mixer) {
      if (m.t === "mix-get") {
        ctl({ t: "mix", channels: Mixer.view() });
        Mixer.options().then((o) => ctl({ t: "mix-options", options: o })).catch(() => {});
      }
      else if (m.t === "mix-vol") Mixer.actions.vol(String(m.id), m.vol, !!m.final);
      else if (m.t === "mix-mute") Mixer.actions.mute(String(m.id), !!m.muted);
      else if (m.t === "mix-remove") Mixer.actions.remove(String(m.id));
      else if (m.t === "mix-add") Mixer.actions.add(m.src);
      else if (m.t === "mix-levels") {
        clearInterval(levelTimer); levelTimer = null;
        // Live meters for the phone's panel, ~8 times a second while it's open.
        if (m.on) levelTimer = setInterval(() => {
          if (!linked()) { clearInterval(levelTimer); levelTimer = null; return; }
          ctl({ t: "mix-levels", ...Mixer.levels() });
        }, 125);
      }
      return;
    }
    if (m.t === "emit" && ALLOWED.has(m.event)) return emit(m.event, ...(Array.isArray(m.args) ? m.args : []));
    if (m.t === "rooms") return send({ t: "rooms" });
    if (m.t === "live") {
      if (m.on && !S.wantLive) { S.wantLive = true; requestStream(); }
      else if (!m.on && S.wantLive) stopStream();
      setStatus();
    }
  }

  // gikopoipoi events and room lists, mirrored to the phone (not stream signalling).
  function forward(m) {
    if (m.t === "event" && /^server-(rtc-message|ok-to-stream|not-ok-to-stream)$/.test(m.event)) return;
    ctl({ t: "relay", msg: m });
  }

  return {
    host, onRelay, forward, status, useCamera, linked, mixerChanged,
    owns: (t) => !!t && phoneTracks.has(t),
    hasCamera: () => !!(video && video.readyState === "live" && linked()),
    audioStream: () => (audio && linked() ? audio : null),
  };
})();
