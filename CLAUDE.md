# Gikocam: working notes

Read README.md first for what the project is. This file is for whoever works on it
(person or Claude), on any machine. The repo is public, so no secrets go in here.

## House rules

- Never add `Co-Authored-By` or any AI attribution to commits or PRs.
- Never ask for, print or commit the access token, the TURN secret or SSH keys.
- Changes to the VPS outside this app's own containers (shared Caddy, firewall,
  other apps) need the owner's OK first. The owner does DNS changes themselves.
- Commit messages with double quotes break in PowerShell: write the message to a
  file and use `git commit -F <file>`.

## Layout

- `index.html`, `app.js`, `app.css`: the phone page. `filters.js` (WebGL filters and
  Steady stabilization), `remote.js` (phone as the PC's camera), `mixer.js` +
  `pcm-worklet.js` (desktop audio mixer), `brb.js` + `brb/` (be-right-back picture).
- `server/`: the relay (Node). It logs in to gikopoipoi and proxies its socket.io,
  because gikopoipoi sends no CORS headers and browsers can't set the
  `private-user-id` header. Video does not go through it: the page does WebRTC
  straight to gikopoipoi's media server. The relay also covers a dropped phone with
  its own BRB stream (`server/brb-stream.js`, @roamhq/wrtc) and hands out TURN creds.
- `desktop/`: Gikocam Desktop (Electron, Windows), loads cam.gikochan.net. See
  desktop/README.md. Needs the .NET 10 SDK for `desktop/native/GikocamAudio`.
- `deploy/`: Dockerfile, compose files, deploy scripts, Caddy and coturn setup.
- `test/`: test pages, served at /test/.

## Hosting

- VPS: DreamHost DreamCompute instance, `debian@208.113.212.33`, SSH key
  `~/.ssh/swash_deploy` (copy it over or add a new key; never in the repo).
- Live: https://cam.gikochan.net, container `gikocam` (compose project gikocam, from `~/gikocam`).
- Test: https://cam-test.gikochan.net, container `gikocam-test` (from `~/gikocam-test`).
- Shared config, outside the release dirs: `~/gikocam-config/` (access-token,
  turn-secret, turnserver.conf), mounted read-only. The access token is re-read
  every 5 s; changing it logs everyone out; an empty file locks the site.
- Shared Caddy for all apps on the VPS: `/opt/docker-platform/Caddyfile`.
- TURN: container `gikocam-turn` (coturn, host network), ports 3478 and 49160-49200/udp.
  Normal deploys don't touch it.
- fail2ban blocks SSH after roughly 15 connections in a few minutes: batch remote
  commands into one `ssh` call.

## Deploying

- Test site: `deploy\deploy-test.ps1` deploys the working tree (uncommitted changes included).
- Live: commit first, then `deploy\deploy.ps1` (deploys `git archive HEAD`).
- A deploy restarts the relay and briefly drops connected phones; they log back in
  by themselves. Check `docker logs --since 10m gikocam` and `/health` afterwards.
- `*.sh`, `Dockerfile` and `*.yml` must stay LF (.gitattributes) or the remote script fails.
- Run deploys from PowerShell, not Git Bash (Git's tar misreads `C:\` paths).
  Don't redirect stderr (`2>&1`) in PowerShell: it makes the deploy look failed.

## Local testing

- `.claude/launch.json` serves the repo at http://localhost:8123 (python http.server).
  The page loads without the relay; tests fake `WebSocket` in the browser.
- No Node on the main PC: syntax-check inside the container
  (`docker exec gikocam-test node --check public/app.js`).
- Cache: reload with `fetch(f, {cache: "reload"})` when an old app.js sticks.

## gikopoipoi facts

- One login per IP: every relay session comes from the VPS address, so the live
  and test sites share it, and testing from your own PC can bump your own session.
- Media server is VP8-only; iPhones encode VP8 in software (the frame-rate
  setting saves battery).
- Viewers only switch pictures on a stream stop + start, hence the stop/restart
  on BRB handover. Right after a stop, gikopoipoi can refuse a start: retry.
- `admin_st` has no stream slots; `takadai` has 2. Rapid repeated logins get HTTP 500.

## iPhone notes

- The phone uses Chrome on iOS (WebKit). The back "Triple Camera" gives zoom 0.5-10.
- iOS ends camera tracks in the background and can leave a dead relay socket
  looking open: the relay answers heartbeats (`hb-ok`) and the page drops a socket
  silent for 7 s.

## Parked

- Spotify control from the phone (plan in README.md).
- Tap-to-focus: iOS has no `pointsOfInterest`; only `focusDistance` on some cameras.
- More than one streamer at once: blocked by the per-IP limit. Options: Desktop
  logging in directly from the home connection, or asking gikopoipoi's admins to
  allow the relay's address. Don't use proxy pools to get around it.
