// Gikocam Desktop: a window around the gikocam page (cam.gikochan.net), plus
// what a browser tab can't do: camera/mic without prompts, keep streaming
// while minimised, keep the PC awake while it runs. The page itself comes from
// the server, so most updates need no reinstall.
"use strict";
const { app, BrowserWindow, session, shell, powerSaveBlocker } = require("electron");
const path = require("node:path");

const APP_URL = process.env.GIKOCAM_URL || "https://cam.gikochan.net/";
const APP_ORIGIN = new URL(APP_URL).origin;
const SMOKE = process.argv.includes("--smoke"); // load, check, exit (for testing)

// Streaming must not slow down when the window is hidden or minimised.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();

const sameOrigin = (url) => { try { return new URL(url).origin === APP_ORIGIN; } catch { return false; } };

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 720, minHeight: 520,
    title: "Gikocam", backgroundColor: "#000000", autoHideMenuBar: true, show: !SMOKE,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  // Stay on gikocam; anything else opens in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!sameOrigin(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });
  win.loadURL(APP_URL);
  return win;
}

app.whenReady().then(() => {
  // Camera, mic and screen/audio capture: allowed for gikocam only.
  const allowed = new Set(["media", "display-capture", "wake-lock", "fullscreen"]);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) =>
    cb(allowed.has(permission) && sameOrigin(details.requestingUrl || wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) =>
    allowed.has(permission) && sameOrigin(origin));

  // While Gikocam runs, keep the PC from going to sleep (you may be streaming
  // through it from your phone while away). The screen can still turn off.
  const blocker = powerSaveBlocker.start("prevent-app-suspension");
  app.on("will-quit", () => powerSaveBlocker.stop(blocker));

  const w = createWindow();
  if (SMOKE) {
    w.webContents.once("did-finish-load", async () => {
      const r = await w.webContents.executeJavaScript(
        "({ title: document.title, desktop: !!window.gikocamDesktop, desktopClass: document.body.classList.contains('desktop') })");
      if (process.argv.includes("--smoke-media")) {
        // Opens the mic for a moment to check access is granted without a prompt.
        r.media = await w.webContents.executeJavaScript(`(async () => {
          try {
            const s = await navigator.mediaDevices.getUserMedia({ audio: true });
            const tracks = s.getTracks().map(t => t.kind + ": " + t.label); s.getTracks().forEach(t => t.stop());
            const devs = (await navigator.mediaDevices.enumerateDevices()).map(d => d.kind + ": " + d.label);
            return { tracks, devs };
          } catch (e) { return { error: e.name + " " + e.message }; }
        })()`);
      }
      if (process.env.GIKOCAM_SMOKE_JS) r.js = await w.webContents.executeJavaScript(process.env.GIKOCAM_SMOKE_JS).catch((e) => "threw: " + e.message);
      console.log("SMOKE " + JSON.stringify(r));
      app.exit(0);
    });
    w.webContents.once("did-fail-load", (e, code, desc) => { console.log("SMOKE FAIL " + code + " " + desc); app.exit(1); });
    setTimeout(() => { console.log("SMOKE TIMEOUT"); app.exit(2); }, 30000);
  }
});

app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on("window-all-closed", () => app.quit());
