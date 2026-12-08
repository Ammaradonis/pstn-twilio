# 01 — Architecture and contracts

## Components

```
                       bestsoftphone.site (CF Pages)
                       └─ /signalwire/*  (lazy chunk, apps/web/src/signalwire)
                             │ HTTPS + Socket.IO /signalwire          │ WSS 7443 + DTLS-SRTP
                             ▼                                        ▼
  signalwire-api.bestsoftphone.site                         sip-signalwire.bestsoftphone.site
  Fly app pstn-signalwire-api (port 3100)                    new Hetzner host (infra/signalwire)
  apps/api/src/signalwire-main.ts                            FreeSWITCH: signalwire_browser,
   ├─ user + owner routes  /api/signalwire/*                             signalwire_carrier
   ├─ switch routes        /api/signalwire/fs/*  ◀── xml_curl, json_cdr, host agent (outbound)
   ├─ realtime             /signalwire namespace                 coturn (turn-signalwire…)
   ├─ maintenance          watchdog, CDR-missing flag, pruning     │ TLS + SRTP, sw_* gateways
   └─ read-only REST client ──GET──▶ SignalWire space            ▼
         │                                                  SignalWire ──▶ PSTN
         ▼
  Postgres (Supabase, schema pstn): signalwire_* tables only;  Redis: signalwire:* keys
```

The SignalWire API is a **separate process and Fly app**. It is built from the same repository
into its own bundle (`pnpm --filter @pstn-twilio/api build:signalwire` → `dist/signalwire/`), and it
boots `SignalwireAppModule`, which contains only Config, Prisma, Redis, the throttler and the
SignalWire module. The Twilio `AppModule` never imports it (tested). Building it does not change
`dist/main.js` (sha256 verified).

## Authentication and authorization

| Caller                                         | How                                                                                                                              | Grants                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Browser user                                   | console JWT (HS256, `JWT_SECRET`), verified locally; user re-read read-only                                                      | OWNER, or an enabled `signalwire_access` row. Owner routes: OWNER only. |
| FreeSWITCH (xml_curl, json_cdr) and host agent | HTTP Basic `signalwire-fs:<SIGNALWIRE_FS_SHARED_SECRET>`, timing-safe; optional source-IP allowlist (`Fly-Client-IP`)            | switch routes only; fails closed with no secret                         |
| SIP device                                     | digest against a per-device credential served by `/fs/directory` (A1 hash only; password shown once to the device, never stored) | REGISTER; INVITE still needs an intent                                  |

## Call authorization (the one path to the carrier)

1. Browser `POST /api/signalwire/calls/prepare {deviceId, kind, destination, callerIdId}`.
   The API checks: destination policy (NANPA only, no N11/emergency/premium/international),
   own suppression list + the console's do-not-call list (read-only), the caller ID belongs to the
   user, is active, confirmed by SignalWire and has a gateway, per-user and account concurrency,
   daily limit, repeated-failure pause. It creates a single-use intent (TTL ≤ 300 s) and returns a
   `sipTarget`.
2. Browser sends INVITE with `X-SW-Intent: <uuid>`.
3. FreeSWITCH asks `POST /api/signalwire/fs/dialplan`. The API requires context `signalwire_users`,
   derives the device from the **digest-authenticated** username (not from any header), re-normalizes
   the dialled number and requires it to equal the intent's, re-checks policy and DNC, and consumes
   the intent atomically (`updateMany … where consumedAt is null and not expired`). Only then does it
   return the one extension that bridges, with the gateway and caller ID **it** chose, SRTP mandatory,
   `PCMU,PCMA`, a `sched_hangup` at the call cap, media timeouts. Every refusal returns "not found",
   so the static dialplan answers `403 SignalWire Call Not Authorized`.
4. A replay of the same intent is refused (`intent_reused`); a race loser gets `intent_race_lost`;
   a re-lookup for the same FreeSWITCH call UUID is idempotent.

## Call state

Statuses: CREATED, AUTHORIZED, INITIATED, RINGING, EARLY_MEDIA, IN_PROGRESS, ON_HOLD, COMPLETED,
BUSY, FAILED, NO_ANSWER, CANCELED, REJECTED.

Authority (highest first): **CDR** > FREESWITCH/PROVIDER > WATCHDOG > API > DEVICE. A lower source
can never overwrite a higher one; a terminal status is only refined by a CDR. An answered call that
later reports a failure is COMPLETED. Changes are compare-and-set on (status, statusSource). Events
are deduplicated by a unique `dedupeKey` in `signalwire_call_events` (Redis is a hint only).

Watchdog (30 s, Redis-locked): unanswered > 5 min or answered past cap + 120 s → hangup command +
WATCHDOG terminal; ended > 10 min without an A-leg CDR → `CDR_MISSING`.

## HTTP contracts (prefix `/api`)

User (`SignalwireUserGuard`): `GET signalwire/bootstrap`, `GET signalwire/device/config`,
`GET|POST signalwire/devices`, `DELETE signalwire/devices/:id`, `POST signalwire/device/credentials`,
`POST signalwire/device/report`, `POST signalwire/dial-check`, `POST signalwire/calls/prepare`,
`POST signalwire/calls/report`, `GET signalwire/calls`, `GET signalwire/calls/by-intent/:intentId`,
`GET signalwire/calls/:id`, `POST signalwire/calls/:id/hangup`, `GET signalwire/recordings`,
`GET signalwire/recordings/:id/media` (always 404: recording off), `GET|PATCH signalwire/settings`,
`GET|POST signalwire/blocked`, `POST signalwire/blocked/remove`, `GET|POST signalwire/contacts`,
`PUT|DELETE signalwire/contacts/:id`, `GET signalwire/diagnostics`.

Owner (`signalwire/admin`, + `SignalwireOwnerGuard`): `GET account-readiness`, `GET|POST caller-ids`,
`PATCH caller-ids/:id`, `POST caller-ids/:id/verify`, `GET|POST suppressions`,
`POST suppressions/remove`, `GET access`, `PUT access/:userId`.

Switch (`signalwire/fs`, `SignalwireSwitchGuard`, always 200 + XML/JSON): `POST directory`,
`POST dialplan`, `POST cdr`, `GET commands`, `POST commands/:id/result`, `POST heartbeat`.

Public: `GET signalwire/health` → `{status, provider, enabled, database}` (nothing configurable).

Bodies are validated with class-validator DTOs pinned per route (`whitelist`, `forbidNonWhitelisted`).

## Realtime

Socket.IO namespace `/signalwire` on the SignalWire API; JWT + grant on handshake; room per user.
Events: `signalwire.ready`, `signalwire.call.updated`, `signalwire.device.registered`,
`signalwire.device.unregistered`, … (all `signalwire.`-prefixed, none collide with `WS_EVENTS`).
Events only invalidate queries; a missed event costs a refresh, never a wrong screen.

## Data (15 tables, 4 enums, all new)

`signalwire_access`, `signalwire_settings`, `signalwire_devices`, `signalwire_sip_credentials`,
`signalwire_caller_ids`, `signalwire_call_intents`, `signalwire_calls`, `signalwire_call_events`,
`signalwire_recordings`, `signalwire_contacts`, `signalwire_blocked_numbers`,
`signalwire_suppressions`, `signalwire_audit_logs`, `signalwire_fs_commands`,
`signalwire_component_status`. No foreign key to any existing table; `userId` is a plain column.
Migration `20261208120000_signalwire_platform` is `CREATE`-only.

## Browser runtime

`apps/web/src/signalwire`: its own fetch client (no global logout, CSP-violation detection), own
JsSIP transport (`bestsoftphone-signalwire` UA, `X-SW-Intent`, Session-Expires 120, ICE policy,
183-with-SDP = early media, inbound declined 480), own ringback (180 only; stopped on early media),
media-stats summary without IPs or SDP, one module-level runtime so a call survives page changes.
"Registered" (green) only after a 200 to REGISTER; the post-call outcome is re-read from the API and
says "unconfirmed" until the CDR lands.

## Media path

Browser ⇄ (direct, or via TURN on `turn-signalwire` 3478/5349, relay 49300–49400) ⇄ FreeSWITCH RTP
20000–20200 (DTLS-SRTP, browser codec PCMU/PCMA/Opus) ⇄ FreeSWITCH ⇄ SignalWire (TLS signalling,
SRTP mandatory, PCMU/PCMA). Opus on the browser leg costs a transcode on the host, not a SignalWire
Opus charge (SignalWire sees G.711).
