// Tells the gikocam page it is running in Gikocam Desktop, and gives its mixer
// the PC audio sources a browser can't capture (see main.js).
"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gikocamDesktop", {
  version: "0.2.0",
  platform: process.platform,
  audio: {
    /** Programs with an audio session: [{pid, root, name, title, active}] */
    list: () => ipcRenderer.invoke("audio:list"),
    /** target: {pid} (that program and its children) or {allExceptGikocam: true} */
    start: (id, target) => ipcRenderer.invoke("audio:start", id, target),
    stop: (id) => ipcRenderer.invoke("audio:stop", id),
    /** cb(id, Uint8Array of 48 kHz stereo float32 PCM) */
    onData: (cb) => { ipcRenderer.on("audio:data", (_e, id, chunk) => cb(id, chunk)); },
    /** cb(id, exitCode, message) */
    onEnd: (cb) => { ipcRenderer.on("audio:end", (_e, id, code, msg) => cb(id, code, msg)); },
  },
});
