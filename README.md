# NOVA 4.0

Cross-platform responsive web app / Telegram Mini App starter for health organization and pet care.

## Files
- `public/index.html` — responsive UI
- `public/sw.js` — service worker for push notifications
- `public/manifest.json` — PWA metadata
- `server.js` — Express API, Telegram Mini App validation, PostgreSQL, Places, AI and Web Push endpoints
- `package.json` — dependencies and scripts
- `.env.example` — required environment variables

## Important limitations
1. This is a starter implementation, not a certified medical product.
2. Booking creates a request in NOVA's database. It does not book a real clinic appointment or confirm availability unless a clinic integration is added.
3. Nearby places require a Google Places API key and enabled Places API (New). Map display uses OpenStreetMap embed.
4. AI requires an API key and may make mistakes. Do not use it for diagnosis, prescriptions or emergencies.
5. Push reminders require PostgreSQL, HTTPS, browser permission, VAPID keys and a running worker. Free Render services sleep; use an always-on worker or external scheduler for dependable delivery. Mobile browser push capabilities vary. This is not an alarm-clock replacement.
6. Telegram Mini App authentication is enforced in production. Open the app from Telegram. Do not disable authentication for production.
7. Do not store unnecessary sensitive medical information. Add privacy policy, consent, retention/deletion controls and security review before public launch.

## Deploy to existing Render service
1. Make a backup branch in GitHub before replacing files.
2. Keep the repository name and existing Render service.
3. Upload/replace files preserving these exact paths:
   - `package.json`
   - `server.js`
   - `public/index.html`
   - `public/sw.js`
   - `public/manifest.json`
4. In Render set:
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Node: 20 or newer
5. Add a PostgreSQL database and set `DATABASE_URL` in the web service environment.
6. Add `BOT_TOKEN`, `APP_URL`, `OPENAI_API_KEY`, `GOOGLE_MAPS_API_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` as needed. Never put secrets in frontend files or send them in chat.
7. Set `APP_URL` to the exact HTTPS Render URL.
8. Deploy and inspect Logs. Check `/api/status`.

## Generate VAPID keys
Run locally:
`npx web-push generate-vapid-keys`

Put the public key in `VAPID_PUBLIC_KEY` and private key in `VAPID_PRIVATE_KEY`.

## Telegram webhook
Set webhook after deployment (replace values privately):
`https://api.telegram.org/bot<TOKEN>/setWebhook?url=<APP_URL>/telegram/webhook`

Never share the token. A successful webhook registration is required for the server's `/start` handler to send the Mini App keyboard.

## Database
The server creates tables automatically when `DATABASE_URL` is configured.
