# Smart Home

Light controls for Hayden HQ: a static page on GitHub Pages plus a Cloudflare Worker that talks to the Govee API.

- **Page:** https://haydenmcw123-lgtm.github.io/smart-home/ (`index.html`, `app.js`, `style.css`)
- **Worker:** https://smart-home.smart-home-worker.workers.dev (`worker/`)

## Where the secrets live

The Govee API key and the HQ passcode are **Cloudflare Worker secrets**. They are never in this repo, in any commit or in the page's code.
- The page asks for the passcode once and keeps it in that browser's localStorage.
- **Forget this device** removes it.

## Rename or regroup lights, or change scenes

Everything is in **`lights.json`**: device names, which room each light is in, the room order, the scenes and the quick colors.
- **Page only** (names, rooms, scenes, colors): edit the file, commit and push. GitHub Pages updates in about a minute.
- **Adding or removing a light:** the Worker only accepts devices listed in `lights.json`, so redeploy it too (see below).

## Deploy the Worker

Run in PowerShell. Use `npx.cmd`, because plain `npx` is blocked by Windows script policy.

```powershell
cd "C:\Claude Projects\smart-home\worker"
npx.cmd wrangler deploy
```

**Change the passcode.** wrangler prompts for the new value. Then enter it again on each device.

```powershell
npx.cmd wrangler secret put HQ_PASSCODE
```

## Worker rules

- **Routes:** only `GET /devices`, `POST /state` and `POST /control`. Every request needs the `X-HQ-Passcode` header.
- **Browser access:** only `https://haydenmcw123-lgtm.github.io` may call it.
- **Device check:** a device must be in `lights.json`.
- **Allowed values:**
  - on/off: 0 or 1
  - brightness: 1–100
  - color: an RGB integer
  - color temperature: 2000–9000 K
- **Rate limit:** at most 60 requests per minute in total, to protect Govee's daily limit.

## Test mode

Open the page with `?test` on the end (for example `…/smart-home/?test`).
- Only the light named in `lights.json`'s `testDevice` (Bed Lamp) really changes.
- Commands for every other light are faked on screen and never sent.
