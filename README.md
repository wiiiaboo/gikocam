# gikocam

Phone camera client for [gikopoipoi](https://gikopoipoi.net): stream from a phone's
browser on the move, with a relay that keeps the session alive, a server-side
"be right back" picture, and a Windows desktop app (`desktop/`) that can use the
phone as its camera and mix in PC audio.

- `index.html`, `app.js`, `remote.js`, `mixer.js`: the phone page (https://cam.gikochan.net)
- `server/`: the relay (gikopoipoi login/socket proxy, session resume, BRB stream, TURN credentials)
- `desktop/`: Gikocam Desktop, see [desktop/README.md](desktop/README.md)
- `deploy/`: Docker, Caddy and coturn setup

## Next steps

### Spotify: pick music from the phone

Goal: a 🎵 panel in the phone page to search Spotify, browse playlists and queue
songs while out, with the music still going into the stream.

**Approach: remote control, the PC plays.** The phone calls the Spotify Web API
(Spotify Connect) to control the Spotify desktop app on the PC. The audio path
does not change: `GikocamAudio` already captures Spotify by process, so the music
reaches the stream through the mixer as it does today.

```
phone (🎵 panel) -- Spotify Web API --> Spotify app on the PC
                                               |
                           GikocamAudio process loopback (exists)
                                               v
                                   mixer -> gikopoipoi stream
```

Why not play on the phone: the Web Playback SDK does not run in mobile
browsers (iOS Safari included), and its audio is DRM-protected, so a page
cannot capture it into WebRTC.

**Panel features:** search, my playlists, now playing (title, artist, art),
play/pause/next/previous, add to queue, Spotify volume, pick the PC as the
playback device.

**Auth:** Authorization Code with PKCE straight from the phone page (no client
secret). Redirect URI `https://cam.gikochan.net/`. Keep the refresh token so
logging in is one-off: on the phone (localStorage) or on the relay next to the
gikopoipoi session.

**Setup needed:**
1. Create an app at developer.spotify.com, add `https://cam.gikochan.net/` (and
   `http://127.0.0.1:8123/` for local testing) as redirect URIs, enable Web API.
2. Scopes: `user-read-playback-state`, `user-modify-playback-state`,
   `user-read-currently-playing`, `playlist-read-private`.
3. Keep the Spotify app open on the PC while streaming so it is a Connect device.

**Spotify limits since February 2026** (check before building):
- the app owner needs Premium, or the app stops working; playback control needs Premium anyway;
- development mode: one Client ID per developer, max 5 users per app (fine for personal use);
- search returns at most 10 results per page (was 50);
- confirm the player endpoints (`/me/player`, `/me/player/devices`, `/me/player/play`,
  `/me/player/queue`, `/me/player/next`) still work for a new dev-mode app.

**First step:** a small spike with the new Client ID: PKCE login on the phone,
list devices, start a song on the PC. If that works, build the full panel.

**Fallback without Spotify setup:** the Windows media session API
(`GlobalSystemMediaTransportControlsSessionManager`) in `GikocamAudio` gives
play/pause/skip plus track title and art for any music app on the PC, sent to
the phone over the existing control channel. No search or song picking, but no
Spotify account setup either.

**Licensing:** Spotify's terms cover personal listening, not rebroadcasting.
Same as playing from the PC today; a royalty-free source is the safe option if
streams grow.

References:
- [Update on Developer Access and Platform Security (Feb 2026)](https://developer.spotify.com/blog/2026-02-06-update-on-developer-access-and-platform-security)
- [February 2026 Web API Dev Mode Changes, migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide)
