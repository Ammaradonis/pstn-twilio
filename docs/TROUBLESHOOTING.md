# Troubleshooting

Symptom → diagnosis → fix. For ambient runbook detail see
[`OPERATIONS.md`](OPERATIONS.md).

## Voice

### Inbound PSTN call does not ring the browser

1. **Check the number is active and owned**
   ```sql
   SELECT id, phone_number_e164, active, user_id
   FROM phone_numbers
   WHERE phone_number_e164 = '+1...';
   ```
   `active=false` or `user_id=null` → the inbound webhook hangs up the call
   on purpose. Reactivate via the UI (`/numbers/:id` → reactivate) or set
   `user_id`.
2. **Check the webhook reached us**

   ```sql
   SELECT created_at, event_type, signature_valid, twilio_sid
   FROM webhook_events
   WHERE event_type = 'voice.inbound'
   ORDER BY created_at DESC
   LIMIT 5;
   ```

   - No row → Twilio never called us. Check the number's voice webhook URL
     in the Twilio Console; rerun `pnpm tsx scripts/twilio-sync.ts configure`.
   - `signature_valid=false` → the `TWILIO_WEBHOOK_BASE_URL` env var does
     not match the actual public URL. Update and redeploy.

3. **Check the browser is registered**: open `/numbers/:id/answer` and look
   at the readiness pills. If `registered=false`, the Twilio Device never
   came online — the user likely denied microphone permission or the Voice
   token expired.
4. **Check Twilio's view**: Twilio Console → _Monitor → Debugger_ will show
   the response we returned. If we returned `<Hangup/>` TwiML, line up the
   reason in the API logs (`req_id` in the response headers).

### Browser shows Twilio `20101` / invalid access token

Twilio rejected the Voice Access Token used by the browser SDK. The token must
be signed with `TWILIO_API_KEY_SECRET`, have `iss=TWILIO_API_KEY_SID`, and
`sub=TWILIO_ACCOUNT_SID`.

- Run `/api/health/twilio` or `/api/diagnostics`; the API now validates the
  Auth Token, API key, and `TWILIO_TWIML_APP_SID` instead of checking only the
  Auth Token.
- Compare the API server clock with Twilio's `Date` response header. The token
  issuer backdates `iat` by five minutes to tolerate small skew, but larger
  drift still requires fixing the host clock.
- Confirm the frontend is calling the intended API. Local dev should use
  `VITE_API_BASE_URL=http://localhost:3000/api`; production should use
  `https://api.bestsoftphone.site/api`.

### Browser shows Twilio `31005` / connection error

Twilio's Voice SDK reports `31005` when its WebSocket connection to Twilio
signaling closes unexpectedly. The frontend keeps a single registered
`Device` alive across route changes, refreshes the token before expiry, and
automatically re-registers after `31005` or token-related signaling errors.

- Check `/api/health/twilio`; it validates the Auth Token, API key, and TwiML
  App path used by browser Voice tokens.
- If it repeats after automatic re-registration, test the local network against
  Twilio Voice SDK connectivity requirements and inspect the browser console
  for the more precise SDK error code.
- Do not keep multiple dial/answer tabs open for different numbers in the same
  browser profile; the current UI intentionally keeps one active Device
  identity registered at a time.

### Browser shows Twilio `31000` / general Voice SDK error

Twilio reports `31000` when the browser SDK cannot give a more specific setup
error. For outbound browser calls, treat it as a TwiML App or outbound webhook
failure until proven otherwise.

- Run `/api/health/twilio`. It now fails if `TWILIO_TWIML_APP_SID` is not
  configured with Voice URL
  `TWILIO_WEBHOOK_BASE_URL/webhooks/twilio/voice/outbound`.
- From the Twilio settings page, run Twilio sync. That updates the TwiML App's
  Voice URL, fallback URL, and status callback URL used by `Device.connect()`.
- If it repeats, check `webhook_events` for recent `voice.outbound` or
  `voice.outbound.rejected` rows. A rejected row means Twilio reached the API
  but the prepared outbound intent, selected number, destination, or browser
  identity did not match.
- Run `pnpm --dir apps/api exec tsx --env-file=../../.env scripts/twilio-sync.ts verify`.
  Active DB numbers missing from the Twilio account are no longer allowed to
  start outbound calls; the API deactivates them on pre-call validation.
- Check Twilio Console → _Monitor → Debugger_ for the underlying webhook error.
  Twilio documents `31000` as generic and says the SDK's `twilioError` field or
  Debugger usually has the useful detail.

### Outbound call drops immediately

- The TwiML App's Voice URL is wrong. It must be
  `https://api.bestsoftphone.site/webhooks/twilio/voice/outbound`.
  Update in Twilio Console → _Voice → TwiML Apps → <app>_.
- Or the `client:` identity does not match the selected number.
  `VoiceWebhookService.handleOutbound` enforces ownership and will return
  `<Hangup/>` if the caller is not authorized. Check
  `audit_logs` for a `voice.token_issued` record; the identity there must
  match the identity Twilio sent.

### The caller hears silence for the whole ring, then the call ends

That is `answerOnBridge="true"` on the outbound `<Dial>`: Twilio does not answer
the browser's leg until the callee picks up, and a client leg gets no early
media. `lib/outbound-ringback.ts` plays the U.S. ringback cadence locally to fill
that gap; if it is silent, the browser refused to start an `AudioContext` (check
the console for an autoplay warning). The Dial page's live-state line reads
"Ringing…" for the same reason: the call is placed, the other phone is ringing.

### "signal timed out" when pressing Next

That message came from `AbortSignal.timeout` on an API request, not from Twilio.
`lib/api-client.ts` now turns it into "The API did not answer after Ns…" and the
timeouts on the call-setup routes are 30 s (prepare) and 20 s (token), because a
cold API must not fail a call. If it still happens, the API — not the browser —
is slow: check `/api/health` and the API logs for that request.

### An iPhone that asked Safari for the "desktop website" looks like an iPad

Safari's _Request Desktop Website_ replaces the iPhone user agent with a Mac's,
so every UA check has to treat "Macintosh + touch points" as an iOS device and
use the screen size (the shortest side is ≤ 440 CSS px on any iPhone) to tell an
iPhone from an iPad. `apps/web/src/voice/lib/device.ts` does that; `isIos()`
keeps working, `iosVersion()` falls back to Safari's `Version/` token, and the
device check-in still reports `iPhone 18 Pro · Safari` / `iPhone`. Guarded by
`device.test.ts`, `push.test.ts` and `e2e/voice-desktop-mode.e2e.test.ts`.

Two things genuinely do not work in that mode, by Apple's design:

- **Web Push.** iOS only delivers notifications to a Home Screen app, and an app
  added while the desktop website is on stays a desktop app. Settings tells the
  user to turn _Request Desktop Website_ off first (`aA` in the address bar).
- **Text zoom.** The page lays out at ~980 px, so the `max-width: 768px` rule
  stops matching; `globals.css` also keys the 16 px input size off
  `(pointer: coarse)` so focusing a field never zooms the page.

### A call between the EU and the U.S. sounds laggy or cuts in and out

The browser's audio enters Twilio at the Voice _edge_ nearest to the caller;
everything after that rides Twilio's backbone. `GET /api/voice/device-config`
picks the edge from the browser's own time zone (`?tz=Europe/Vienna` →
Frankfurt, `?tz=America/Chicago` → Ashburn). A caller in Europe on `ashburn`
would cross the Atlantic twice over the public internet. Reconnect voice (or
reload) after a device sits on a far edge, and check the edge the live call
reports in the call-quality panel.

## SMS

### Inbound SMS not appearing in the inbox

- `webhook_events` lacks a recent `messaging.inbound` row → Twilio didn't
  hit us. Verify webhook URL in the Twilio Console, rerun the sync script.
- Row present, `signature_valid=false` → `TWILIO_WEBHOOK_BASE_URL`
  mismatch.
- Row present, valid signature, but no `sms_messages` row → look at the
  API logs around the `created_at` time. The most common cause is the
  `To` value not matching any `phone_numbers.phone_number_e164` (e.g. a
  released number).
- The WebSocket event fired but the UI did not update → the browser tab
  is on a different number's inbox, or `socket.io` reconnected and missed
  the broadcast. Refreshing the page rehydrates from the DB.

### Outbound SMS stuck in `QUEUED` / `SENT` indefinitely

- Twilio status callbacks deliver `delivered`/`undelivered` async. If a
  message stays in `SENT` for > 5 minutes, the status callback URL is
  misconfigured; fix it with `scripts/twilio-sync.ts configure`.
- Check the Twilio Console's _Messaging → Logs_ — Twilio shows the carrier
  response code (`30007` = filtered, `30008` = unknown).

## Auth & sessions

### "Missing auth token" on `/socket.io`

The bearer JWT was not attached. Check `apps/web/src/lib/realtime.ts` is
reading `useAuthStore.getState().token` and passing it via
`io({ auth: { token } })`. Reload the page after sign-in.

### Bootstrap endpoint returns 403

`BOOTSTRAP_TOKEN` is unset (correct, after first use) — the endpoint is
intentionally one-shot. To create a new owner, restore the env var,
re-bootstrap, then unset again.

## Database

### `PrismaClientInitializationError` on boot

The pooled `DATABASE_URL` is unreachable. Confirm:

- Neon project is not suspended (free tier auto-suspends).
- `?sslmode=require&channel_binding=require` is on the connection string.
- The Fly machine region can reach Neon (Neon's AWS region must allow
  egress; this is rarely a problem).

### Migrations fail on deploy

`prisma migrate deploy` is idempotent — re-running is safe. If a failure
persists:

- Use `DIRECT_DATABASE_URL` for migrations, not the pooled URL.
- The migration file in `apps/api/prisma/migrations/` may need a manual
  `--create-only` step if it includes an unsupported operation.

## Redis

### `ECONNREFUSED` on Redis ping

- `REDIS_URL` is missing or wrong (must start with `rediss://` for TLS).
- Upstash database is paused (free tier).
- The Fly machine and Upstash region are too far apart — Redis ping is a
  good latency signal in `/api/diagnostics`.

## Webhook signature mismatches

A non-zero rate of `signature_valid=false` rows means one of:

1. `TWILIO_WEBHOOK_BASE_URL` ≠ the URL Twilio is actually calling. The
   guard reconstructs the canonical URL from
   `TWILIO_WEBHOOK_BASE_URL + req.originalUrl` and validates against
   the Auth Token; any prefix mismatch (e.g. http vs https, trailing
   slash, custom port) breaks the HMAC.
2. The wrong Twilio sub-account is signing the webhook. Each Twilio
   sub-account has its own Auth Token; ensure `TWILIO_AUTH_TOKEN`
   matches the account that owns the number.
3. Someone is actively replaying webhooks. The guard rejects them with
   403; the only damage is the row in `webhook_events`. Use it as an
   alert signal.

## CI / build

### `pnpm typecheck` works locally but fails in CI

CI installs from `pnpm-lock.yaml` with `--frozen-lockfile`. If you added
a dependency without committing the lockfile, CI will reject it. Always
commit the lockfile alongside `package.json` changes.

### `prisma generate` fails

The `prisma` directory must exist relative to `apps/api/`. The Dockerfile
copies it explicitly because `pnpm deploy --prod` does not include
non-package files by default.
