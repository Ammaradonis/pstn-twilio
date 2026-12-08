# 11 — Final report (Phase 0 + Phase 1)

Date: 2026-12-08. Scope: audit, isolation boundary, SignalWire-only foundation. **Nothing was
deployed, provisioned, bought or called.**

## A. Architecture

- **Service boundaries.** A separate NestJS process (`signalwire-main.ts` → `SignalwireAppModule`,
  own bundle `dist/signalwire/`), a separate Fly app (`pstn-signalwire-api`, port 3100), a separate
  FreeSWITCH + coturn host (`infra/signalwire`), and a code-split web area at `/signalwire/*` with
  its own fetch client, SIP stack and Socket.IO namespace `/signalwire`.
- **DNS (planned, not created).** `signalwire-api.bestsoftphone.site` → Fly;
  `sip-signalwire.` and `turn-signalwire.bestsoftphone.site` → the new host (DNS-only).
- **Network.** Host firewall opens 22 (admin CIDR), 7443/tcp (WSS), 20000–20200/udp (RTP),
  3478, 5349, 49300–49400/udp (TURN). No carrier port is open: the SignalWire trunk is an outbound
  TLS registration. Event Socket on loopback only.
- **Database.** Same Supabase server, 15 new `signalwire_*` tables + 4 enums, CREATE-only migration,
  no foreign key to existing tables. Reads `users` and `do_not_call_numbers` read-only.
- **Carrier integration.** One FreeSWITCH gateway `sw_*` per caller ID, each registered with its
  own SignalWire SIP endpoint (Send As = that caller ID), TLS + SRTP mandatory, PCMU/PCMA. The API
  alone chooses the gateway, after consuming a single-use call intent.
- **Authentication.** Users: the console JWT verified read-only + OWNER or a `signalwire_access`
  grant. Switch → API: HTTP Basic with a dedicated secret (+ optional IP allowlist). SIP: per-device
  short-lived digest credentials served by the API's directory (A1 hash stored, never the password).
- **Media path.** Browser ⇄ (TURN if needed) ⇄ FreeSWITCH (DTLS-SRTP) ⇄ SignalWire (SRTP) ⇄ PSTN.

Details: [01-ARCHITECTURE](01-ARCHITECTURE.md).

## B. Preservation proof

Inspected (read-only): the Twilio API entry points, modules, routes, env names, Prisma schema,
Socket.IO events, web Voice SDK runtime, CSP, Fly config and release command; the BulkVS host
(config tree, compose, nftables persisted + live, containers, sofia profiles, `bulkvs` gateway),
its repository tree and env names; the SignalWire space (GET only).

Changes to existing configuration: **none.**

**No existing Twilio or BulkVS infrastructure was modified.**

Exactly five existing repository files were edited, each **additively** (0 deleted lines):
`apps/api/package.json` (+3: `build:signalwire`, `dev:signalwire`, `start:signalwire`),
`apps/api/prisma/schema.prisma` (+365: SignalWire models after a marker),
`packages/shared/src/index.ts` (+3: export), `apps/web/src/app.tsx` (+15: lazy `/signalwire/*`
route), `apps/web/src/components/require-auth.tsx` (+5: `/signalwire` is not redirected by
`experience`). Twilio API `dist/main.js` is byte-identical after building SignalWire.

**A-1 applied 2026-12-08 ~10:30 UTC** (approved by the owner): `prisma migrate deploy` from the
operator PC against the production Supabase DB (schema `pstn`). `migrate status` before showed
exactly one pending migration, `20261208120000_signalwire_platform`. A read-only fingerprint of
every existing object in `pstn` (47 tables incl. owner/ACL/RLS, 606 columns, 146 indexes, 94
constraints, 64 enum labels, 0 triggers) is **identical before and after**. The 25 existing
`_prisma_migrations` rows are the same set; only the read order of two same-named rows (the
failed + successful attempts of `20261206120000_softphone_freeswitch_bulkvs`) differed. After:
15 `signalwire_*` tables (0 rows), 4 `Signalwire*` enums, 46 indexes, 24 constraints, migration
row finished, `migrate status` "up to date". The next `pstn-twilio-api` deploy has nothing
SignalWire-related left to apply.

## C. Implementation

- **Files created:** `apps/api/src/signalwire/` (31), `apps/api/src/signalwire-main.ts`,
  `signalwire-app.module.ts`, `apps/api/nest-cli.signalwire.json`, `webpack.signalwire.config.js`,
  migration `20261208120000_signalwire_platform`; `packages/shared/src/signalwire/` (7);
  `apps/web/src/signalwire/` (22); `deploy/signalwire/` (3); `infra/signalwire/` (43);
  `docs/signalwire/` (10).
- **Files modified:** the five additive edits in B.
- **New services:** SignalWire API process; SignalWire FreeSWITCH, coturn and host agent (as code).
- **New routes:** web `/signalwire/{dial,calls,contacts,recordings,voicemail,settings,diagnostics,owner}`;
  API `/api/signalwire/*`, `/api/signalwire/admin/*`, `/api/signalwire/fs/*` (01-ARCHITECTURE).
- **New API contracts:** shared DTOs in `packages/shared/src/signalwire/types.ts`; dial policy and
  call-state machine in the same package.
- **New tables:** 15 (`signalwire_access` … `signalwire_component_status`), 4 enums.
- **New env names:** API — `SIGNALWIRE_PLATFORM_ENABLED`, `SIGNALWIRE_SPACE`,
  `SIGNALWIRE_PROJECT_ID`, `SIGNALWIRE_API_TOKEN`, `SIGNALWIRE_CARRIER_SIP_DOMAIN`,
  `SIGNALWIRE_WSS_URL`, `SIGNALWIRE_SIP_DOMAIN`, `SIGNALWIRE_FS_SHARED_SECRET`,
  `SIGNALWIRE_FS_ALLOWED_IPS`, `SIGNALWIRE_TURN_SECRET`, `SIGNALWIRE_TURN_URLS`,
  `SIGNALWIRE_STUN_URLS`, `SIGNALWIRE_TURN_TTL_SECONDS`, `SIGNALWIRE_CREDENTIAL_TTL_HOURS`,
  `SIGNALWIRE_MAX_CALL_SECONDS`, `SIGNALWIRE_MAX_CONCURRENT_CALLS(_PER_USER)`,
  `SIGNALWIRE_DAILY_CALL_LIMIT`, `SIGNALWIRE_INTENT_TTL_SECONDS`, `SIGNALWIRE_DEVICE_LIMIT`,
  `SIGNALWIRE_REPEATED_FAILURE_THRESHOLD`, `SIGNALWIRE_REPEATED_FAILURE_WINDOW_MINUTES`,
  `SIGNALWIRE_HONOR_SHARED_DNC`, `SIGNALWIRE_CORS_ORIGINS`, `SIGNALWIRE_PORT`; web —
  `VITE_SIGNALWIRE_API_BASE_URL` (optional, has a default); host — `SIGNALWIRE_FS_PUBLIC_IP`,
  `SIGNALWIRE_FS_ESL_PASSWORD`, `SIGNALWIRE_API_URL`. The three REST names already exist in root `.env`.
- **New deployment configuration:** `deploy/signalwire/{fly.toml,api.Dockerfile,.env.example}`
  (no `release_command`), `infra/signalwire/**`.

## D. Tests (actual results, 2026-12-08)

| Layer                                                                         | Result                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit — shared policy + state machine                                          | 92 passed (60 + 32)                                                                                                                                                                                                                                                                 |
| Unit — API SignalWire (crypto 6, XML 7, CDR 5, intents 20, calls 11)          | 49 passed                                                                                                                                                                                                                                                                           |
| Integration — HTTP e2e through the real `SignalwireAppModule` (fake DB/Redis) | 9 passed, incl. enroll → credential → REGISTER lookup → prepare → INVITE lookup → CDR                                                                                                                                                                                               |
| Integration — infra vs API consistency                                        | 12 passed                                                                                                                                                                                                                                                                           |
| Host agent (Python)                                                           | 14 passed                                                                                                                                                                                                                                                                           |
| Web — SignalWire transport (fake JsSIP), runtime (fake transport), API client | 24 passed                                                                                                                                                                                                                                                                           |
| Browser tests (real Chromium)                                                 | **not run** — nothing is deployed                                                                                                                                                                                                                                                   |
| Registration tests                                                            | **not run** — no switch                                                                                                                                                                                                                                                             |
| Media tests                                                                   | **not run** — no switch                                                                                                                                                                                                                                                             |
| Carrier tests                                                                 | **not run** — no SIP endpoint; no call placed                                                                                                                                                                                                                                       |
| Twilio preservation                                                           | API suite **725/725** (59 files) = 639 pre-existing Twilio/BulkVS/console tests + 86 SignalWire; web suite **460/460** (42 files) = 436 pre-existing + 24 SignalWire; shared **231/231**; preservation test 16/16; `dist/main.js` hash unchanged; typecheck + lint clean (API, web) |
| BulkVS preservation                                                           | live fingerprint identical before/after (00-AUDIT §4)                                                                                                                                                                                                                               |

## E. Cost

| Item                     | Amount                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| One-time setup           | $0 required; ≥ $5 credit only if the space is in trial mode                                                         |
| Monthly infrastructure   | Hetzner `cx23` (price to confirm at plan) + IPv4 €0.50; Fly 512 MB machine (price per Fly at deploy)                |
| SignalWire number rental | $0 using the verified caller ID; $0.50/month if a local number is needed                                            |
| Inbound minutes          | $0 (not enabled)                                                                                                    |
| Outbound minutes         | $0.0030 SIP + $0.0080 local = $0.0110/min (sum inferred; increment not documented)                                  |
| Recording / storage      | $0 (off)                                                                                                            |
| TURN bandwidth           | no per-GB charge expected within the server's included traffic (to confirm); ~39 MB/hour/direction per relayed call |
| Other                    | unregistered 911: $100 per call (blocked in 4 layers); E911 $0.75/month/number (not used)                           |

## F. Remaining blockers

| Gate(s)                                                                                               | Needs                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial status, balance                                                                                 | **SignalWire account action** (dashboard check); **approval** A-5 if trial                                                                                                                                                                                |
| Migration applied                                                                                     | done 2026-12-08 (A-1)                                                                                                                                                                                                                                     |
| API running                                                                                           | A-2 approved 2026-12-08, **blocked**: the Fly deploy token in env.txt cannot create apps (`unauthorized`) and the PC's flyctl login hangs non-interactively → **owner action**: `fly apps create pstn-signalwire-api --org personal` in your own terminal |
| Host, FreeSWITCH, coturn, ICE, DTLS, RTP, echo                                                        | **infrastructure** + **approval** A-3                                                                                                                                                                                                                     |
| Trusted WSS                                                                                           | **DNS** + **approval** A-7                                                                                                                                                                                                                                |
| Site may reach the API                                                                                | **code** (CSP line) + **approval** A-8                                                                                                                                                                                                                    |
| Gateway, caller ID on a call                                                                          | **SignalWire account action** + **approval** A-4 (A-6 if a number is needed)                                                                                                                                                                              |
| Outbound PSTN, DTMF, hold, CDR, codec                                                                 | **approval** A-10 (one call)                                                                                                                                                                                                                              |
| Recording                                                                                             | **compliance decision** (consent policy), then code to enable                                                                                                                                                                                             |
| Inbound + voicemail                                                                                   | **approval** (number), **compliance decision** (E911 address), then code (Phase 7)                                                                                                                                                                        |
| Template details unproven against SignalWire (gateway realm/proxy, Send As with a verified caller ID) | proven only by A-4 + echo/PSTN                                                                                                                                                                                                                            |

## G. Final readiness statement

1. **Does `/signalwire` load?** In code, yes; locally it typechecks and its tests pass. It ships with
   the next CF Pages build of `main`, and until the SignalWire API is deployed (and CSP allows it) it
   shows "SignalWire API unreachable". It has **not** been opened in a real browser against a live API.
2. **Can the real browser register?** **No.** There is no SignalWire switch yet.
3. **Is the SIP connection trusted?** **No.** No DNS record or certificate exists.
4. **Is two-way audio verified?** **No.** No echo test has been possible.
5. **Does the SignalWire gateway work?** **No.** No SIP endpoint exists; the gateway is a template.
6. **Can one authorized PSTN call be completed?** **No.** Not attempted; needs A-1…A-4, A-7…A-10.
7. **Are inbound calls ready?** **No.** Inbound is deliberately not enabled (no number; refused 480).
8. **Are Twilio and BulkVS completely unchanged?** **Yes**: no Twilio or BulkVS resource,
   configuration or credential was touched; the BulkVS host's fingerprint is identical; repository
   edits to shared files are additive and every existing test passes.
