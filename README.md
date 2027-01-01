# Relay

A personal web proxy: an installable app on GitHub Pages (the files at the top level) and a relay that runs on your PC (`relay/`).

## Setup

1. **Start the relay.** Install Node.js 20 or newer, download this repository, and double-click `relay/start-relay.bat`. Keep the window open. The first run creates your key in `relay/key.txt`.
2. **Connect.** Open https://sevnex.github.io/proxy/ in Chrome or Edge on the same PC, paste the key, and allow local network access if asked.
3. **Install.** Use the install icon in the browser's address bar.

## Other devices

`localhost` only works on the PC running the relay. For a phone or laptop, put an HTTPS tunnel in front of port 8080 and use its address in the app's settings. With Tailscale on both devices: `tailscale serve --bg 8080`.

## Good to know

- Sites see your PC's internet address, and the relay can read everything you load through it.
- Never commit `relay/key.txt` (it's in `.gitignore`). Delete it and restart to get a new key.
- All sites share one browser origin here, so a malicious page could read another site's data. Don't sign in to banking, email or other important accounts.
- The relay refuses addresses on your PC or home network.
- Heavy web apps, DRM video, CAPTCHAs and "Sign in with Google" often won't work.
