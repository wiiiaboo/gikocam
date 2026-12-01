// Tells the gikocam page it is running in Gikocam Desktop. Nothing else is
// exposed yet; the audio mixer's native sources will be added here.
"use strict";
const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("gikocamDesktop", {
  version: "0.1.0",
  platform: process.platform,
});
