# 00 — Phase 0 audit

Date: 2026-12-07/08. Method: reading the repository, read-only SSH to the BulkVS host, and
read-only `GET` requests to the SignalWire REST API. **No resource was created, changed or deleted
anywhere.**

## 1. What already exists (and stays untouched)

### Twilio console (production)

| Piece                               | Where                                                                             | Inspected for                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| NestJS API `AppModule`, `main.ts`   | `apps/api/src`, Fly app `pstn-twilio-api`                                         | entry points, global guards, prefix `api`, Socket.IO default namespace      |
| Voice SDK runtime, Device lifecycle | `apps/web/src/hooks/use-voice-device*`, `@twilio/voice-sdk` (pnpm-patched 2.18.4) | must not be imported by SignalWire code                                     |
| Access tokens, TwiML, webhooks      | `apps/api/src/voice`, `webhooks`, `calls`                                         | route names (`/voice/*`), env names (`TWILIO_*`)                            |
| Recordings, archiver, voicemail     | `apps/api/src/recordings`                                                         | tables, R2 usage                                                            |
| Call history + reconciliation       | `calls` tables                                                                    | no SignalWire write may touch them                                          |
| Web Push, Socket.IO events          | `WS_EVENTS` in shared                                                             | SignalWire events must not collide                                          |
| Auth                                | `auth` module, `JWT_SECRET`, `users` table                                        | SignalWire verifies the same JWT read-only                                  |
| Web deploy                          | CF Pages from GitHub, `public/_headers` CSP                                       | CSP blocks any new API host until changed                                   |
| CI/CD                               | GitHub Actions billing-locked; API deployed by hand with flyctl                   | `deploy/fly.toml` has a `release_command` that runs `prisma migrate deploy` |

### FreeSWITCH + BulkVS softphone

| Piece       | Where                                                                              | Inspected for                          |
| ----------- | ---------------------------------------------------------------------------------- | -------------------------------------- |
| Host        | Hetzner, 2.31.210.157, compose project `pstn-softphone-dev`                        | fingerprinted before and after (§4)    |
| Config tree | `/opt/softphone/infra/freeswitch/conf` (server copy differs from repo)             | hash                                   |
| Profiles    | `internal` (WSS 7443, context `softphone-internal`), `external` (BulkVS, UDP 5060) | names must not be reused               |
| Gateway     | `bulkvs`, IP-auth                                                                  | must never appear in SignalWire config |
| Firewall    | nftables `table inet softphone`                                                    | hash of persisted + live table         |
| TLS         | Let's Encrypt for `sip.bestsoftphone.site`                                         | name must not be reused                |
| coturn      | relay 49160–49200                                                                  | windows must not overlap               |
| API side    | `apps/api/src/softphone`, `/api/softphone/*`, `SOFTPHONE_*`/`FREESWITCH_*` env     | SignalWire must import none of it      |

## 2. Findings that shaped the design

1. **The Twilio deploy runs migrations.** `deploy/fly.toml`'s `release_command` applies every pending
   Prisma migration on the next `pstn-twilio-api` deploy. The SignalWire migration lives in the shared
   migrations folder, so it will be applied by that deploy (or manually). Either is approval-gated
   (A-1). The migration is `CREATE`-only on `signalwire_*` objects; a test proves it.
   **Applied by hand on 2026-12-08 under A-1** (11-FINAL-REPORT §B), so no Twilio deploy will carry it.
2. **A shared JWT is the only practical login.** SignalWire verifies the console's HS256 JWT with the
   same `JWT_SECRET` and re-reads the user read-only. It never issues, refreshes or revokes a session,
   and its 401s never log the console out.
3. **The REST token is not a SIP credential.** SignalWire SIP endpoints are separate resources with
   their own username/password. None exists yet (§3).
4. **`default_send_as` is `random`** on the space's SIP profile. A SIP endpoint created without an
   explicit "send as" would place calls from a random number of the account. Every gateway therefore
   maps to exactly one caller ID, set explicitly on the SignalWire side, and the API picks the gateway.
5. **Trial mode blocks SIP outbound** per SignalWire's docs. The account type reads `Full`, but trial
   status is not exposed by the project token, so it is an open gate (G-ACCT).
6. **911 on SIP endpoints is undocumented** and an unregistered 911 call costs $100 per SignalWire's
   E911 page. Emergency numbers are refused in four places (shared policy, API, dialplan binding,
   static dialplan).
7. **Pre-existing, not fixed (outside scope):** the Twilio `AppModule` never registers
   `ThrottlerGuard`, so its `@Throttle` limits are inert. `softphone.config.ts` says `SIGNALWIRE_*` is
   "not read by the API", which is now stale for the separate SignalWire process (the Twilio process
   still does not read them). Reported only; Twilio and BulkVS code is read-only for this work.

## 3. SignalWire account, read-only (2026-12-07)

See [02-ACCOUNT-READINESS](02-ACCOUNT-READINESS.md). Summary: project active, type `Full`, region
preference `us-west`; 0 SIP endpoints, 0 phone numbers, 1 verified caller ID (ends 4041), 0 apps,
0 calls; balance not readable with a project token; the one API token carries every permission
including `management` (the code uses GET only).

## 4. BulkVS host fingerprint, before and after

Read-only commands over SSH (`~/.ssh/hetzner_key`), run at the start of Phase 0 and again after all
Phase 1 work:

| Item                                                      | Before             | After                                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FreeSWITCH config tree (23 files, sha256, certs excluded) | `7bfbafbdde1b7a86` | `7bfbafbdde1b7a86`                                                                                                                                                                                   |
| compose file                                              | `fa4e5551a07625d8` | `fa4e5551a07625d8`                                                                                                                                                                                   |
| `/etc/nftables.conf`                                      | `b51d8753768fa431` | `b51d8753768fa431`                                                                                                                                                                                   |
| live `table inet softphone`, stateless                    | —                  | `b51d8753768fa431` (= the persisted file)                                                                                                                                                            |
| containers, sofia profiles, `bulkvs` gateway state        | recorded           | identical                                                                                                                                                                                            |
| full `nft list ruleset`                                   | `6f3763f4…`        | `f2a52f54…` — **volatile by design**: Docker's iptables-nft tables carry 19 `counter` rules and fail2ban is active. Not a config change; the stateless table hash above replaces it as the baseline. |

Newest file in the config tree: 2026-12-07 19:28; `/etc/nftables.conf`: 2026-12-07 13:37 (both
before this work).

## 5. The isolation boundary

Shared, read-only: the `users` row (id, email, role, disabledAt), `JWT_SECRET`, the
`do_not_call_numbers` table (read to honour the console's DNC), the Postgres server and Redis.

Shared, write: none outside `signalwire_*` tables and `signalwire:*` Redis keys.

Everything else is separate: process (own entry point and bundle), Fly app, domain, Socket.IO
namespace `/signalwire`, web code-split chunk and fetch client, FreeSWITCH host and config tree,
TURN, firewall, TLS certificate, env names (`SIGNALWIRE_*` only), gateways (`sw_*` only), CDR
pipeline, audit log, runbooks. `signalwire-preservation.test.ts` and `signalwire-infra.test.ts`
enforce it.
