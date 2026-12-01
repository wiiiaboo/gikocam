# Gikocam Desktop (Windows)

A window around the gikocam page (https://cam.gikochan.net) that streams to
gikopoipoi from the PC. The page comes from the server, so most changes reach
the app without rebuilding it. The app itself adds:

- camera and microphone access for gikocam without prompts;
- streaming that keeps going while the window is minimised or covered;
- keeping the PC awake while the app is open (the screen may still turn off);
- a camera picker that falls back to the next camera if one is busy (e.g. open in OBS).

- the audio mixer's PC sources (🎚️ in the app): all PC sound except Gikocam, or a
  single program such as Spotify. `native/GikocamAudio` is a small .NET helper
  (`gikocam-audio.exe`) using Windows process loopback; the app runs it and pipes
  the sound into the page.

## Build

Needs Node.js and the .NET 10 SDK. From this folder:

```
dotnet publish native/GikocamAudio -c Release -o native/bin
npm install
node node_modules/electron/install.js     # only if npm skipped Electron's download
npm run package                           # -> dist/Gikocam-win32-x64/Gikocam.exe
```

The helper is framework-dependent: the PC needs the .NET 10 runtime.

`npm start` runs it without packaging. `GIKOCAM_URL=http://localhost:8124/` points it
at a local relay; `--smoke` loads the page, prints a check line and exits.
