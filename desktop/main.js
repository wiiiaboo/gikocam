// Gikocam Desktop: a window around the gikocam page (cam.gikochan.net), plus
// what a browser tab can't do: camera/mic without prompts, keep streaming
// while minimised, keep the PC awake while it runs. The page itself comes from
// the server, so most updates need no reinstall.
"use strict";
const { app, BrowserWindow, session, shell, powerSaveBlocker, ipcMain } = require("electron");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");

const APP_URL = process.env.GIKOCAM_URL || "https://cam.gikochan.net/";
const APP_ORIGIN = new URL(APP_URL).origin;
const SMOKE = process.argv.includes("--smoke"); // load, check, exit (for testing)

// Streaming must not slow down when the window is hidden or minimised.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
// The mixer's audio must run without waiting for a click.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();

const sameOrigin = (url) => { try { return new URL(url).origin === APP_ORIGIN; } catch { return false; } };

// ------------------------------------------------------------------ audio sources for the mixer
// native/GikocamAudio (gikocam-audio.exe) captures one program's sound, or all
// PC sound except Gikocam, and writes 48 kHz stereo float PCM to stdout. The
// page's mixer gets the chunks over IPC. Only the gikocam page may use this.
const HELPER = app.isPackaged
  ? path.join(process.resourcesPath, "gikocam-audio.exe")
  : path.join(__dirname, "native", "bin", "gikocam-audio.exe");
const captures = new Map(); // id -> child process
const MAX_CAPTURES = 8;
const fromApp = (e) => sameOrigin(e.senderFrame && e.senderFrame.url);

ipcMain.handle("audio:list", (e) => new Promise((resolve) => {
  if (!fromApp(e)) return resolve([]);
  execFile(HELPER, ["list"], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
    if (err) return resolve({ error: String(err.message || err) });
    resolve(stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((x) => x && x.root !== process.pid)); // never offer Gikocam itself
  });
}));

// target: {pid} for one program (and its children), or {allExceptGikocam: true}
ipcMain.handle("audio:start", (e, id, target) => {
  if (!fromApp(e) || !/^[\w-]{1,40}$/.test(String(id)) || captures.has(id)) return false;
  if (captures.size >= MAX_CAPTURES) return false;
  const all = !!(target && target.allExceptGikocam);
  const pid = all ? process.pid : Number(target && target.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const child = spawn(HELPER, ["capture", String(pid), all ? "exclude" : "include"], { windowsHide: true });
  captures.set(id, child);
  const wc = e.sender;
  let err = "";
  child.stdout.on("data", (chunk) => { if (!wc.isDestroyed()) wc.send("audio:data", id, chunk); });
  child.stderr.on("data", (d) => { err = (err + d).slice(-500); });
  child.on("exit", (code) => {
    if (captures.get(id) === child) captures.delete(id);
    if (!wc.isDestroyed()) wc.send("audio:end", id, code, err.trim());
  });
  return true;
});

ipcMain.handle("audio:stop", (e, id) => {
  if (!fromApp(e)) return false;
  const child = captures.get(id);
  if (child) { captures.delete(id); child.kill(); }
  return !!child;
});
app.on("will-quit", () => { for (const c of captures.values()) c.kill(); });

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
      if (process.env.GIKOCAM_SMOKE_SHOT) {
        const img = await w.webContents.capturePage();
        require("node:fs").writeFileSync(process.env.GIKOCAM_SMOKE_SHOT, img.toPNG());
      }
      console.log("SMOKE " + JSON.stringify(r));
      app.exit(0);
    });
    w.webContents.once("did-fail-load", (e, code, desc) => { console.log("SMOKE FAIL " + code + " " + desc); app.exit(1); });
    setTimeout(() => { console.log("SMOKE TIMEOUT"); app.exit(2); }, Number(process.env.GIKOCAM_SMOKE_TIMEOUT || 30000));
  }
});

app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on("window-all-closed", () => app.quit());
