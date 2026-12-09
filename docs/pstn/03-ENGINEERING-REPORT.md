# Engineering report — VoIP.ms and Telnyx browser softphones

Date: 2026-12-09. Baseline commit: `f5200f6`. Delivered commits: `f7a3422`,
`ffdd80f`, `0b8e570` (branch `main`).

Verdict vocabulary, used strictly below:

- **implemented** — code exists, tests pass.
- **configured** — a live system was changed and the change was observed.
- **mocked** — exercised against a fixture.
- **live** — exercised against the real provider or the real switch.
- **manual** — needs a human with portal access.
- **NOT RUN** — not executed, with the blocking reason.

---

## 1. Architecture implemented

One FreeSWITCH media server (host `2.31.210.157`, version 1.11.4), one NestJS API,
one database schema. Two new carriers are **additive** to the existing platform:

```
Browser (JsSIP over WSS) ──► FreeSWITCH internal :7443 (shared, unchanged)
                                  │  INVITE carries only an intent id
                                  ├─ voipms_carrier :5062 ─ voipms_gateway ─► VoIP.ms
                                  └─ telnyx_carrier :5064 ─ telnyx_gateway ─► Telnyx
                                  │  ESL loopback :8021
                             fs-agent (container) ──HTTPS+HMAC──► API
                                  │
                        NestJS: /api/pstn/dialplan, /api/voipms/*, /api/telnyx/*
                                  │
                     Supabase PG · Upstash Redis · Cloudflare R2
```

Three design decisions carry the isolation:

1. **A second `mod_xml_curl` dialplan binding** (`dialplan_pstn`) ordered _before_ the
   existing one. It answers only for the two new carrier contexts, and for browser
   calls it peeks at the intent without consuming it — so a BulkVS call falls through
   to the untouched binding and its XML is unchanged.
2. **The gateway is derived from the number's provider** inside the API, never from
   anything the browser sends.
3. **The provider modules never import each other**; both import one shared
   `PstnModule`.

## 2. Files created

API (`apps/api/src/providers/`): `pstn.module.ts`, `pstn.config.ts`,
`pstn.registry.ts`, `pstn-calls.service.ts`, `pstn-numbers.service.ts`,
`pstn-inbound.service.ts`, `pstn-messages.service.ts`,
`pstn-webhook-events.service.ts`, `pstn-registration.service.ts`,
`pstn-freeswitch-health.service.ts`, `pstn-dialplan.controller.ts`,
`pstn-dialplan.xml.ts`, `pstn-health.controller.ts`,
`voipms/{voipms.module,voipms-api.client,voipms.service,voipms.controller,voipms-webhooks.controller}.ts`,
`telnyx/{telnyx.module,telnyx-api.client,telnyx.service,telnyx.controller,telnyx-webhooks.controller}.ts`
plus five test files.

Shared: `packages/shared/src/pstn/{types.ts,dial-policy.ts,index.ts,pstn-policy.test.ts}`.

Web: `apps/web/src/pstn/{pstn-app.tsx,lib/pstn-api.ts,lib/pstn-device.ts,
hooks/use-pstn-device.tsx,components/pstn-ui.tsx,components/call-bar.tsx,
pages/overview.tsx,pages/numbers.tsx,pages/console.tsx,lib/pstn-api.test.ts}`,
`apps/web/src/voipms/voipms-app.tsx`, `apps/web/src/telnyx/telnyx-app.tsx`.

FreeSWITCH: `infra/freeswitch/conf/sip_profiles/{voipms_carrier,telnyx_carrier}.xml`,
`infra/freeswitch/conf/dialplan/pstn_carrier_refusal.xml`.

Migration: `apps/api/prisma/migrations/20261209120000_pstn_voipms_telnyx/migration.sql`.

Bridge: `apps/fs-agent/src/esl-parse.ts` + two test files.

Docs: `docs/pstn/{00-ENVIRONMENT,01-ARCHITECTURE,02-STATUS,03-ENGINEERING-REPORT}.md`.

## 3. Files modified

`apps/api/src/app.module.ts` (append three modules), `prisma/schema.prisma`
(additive), `softphone/{softphone.module.ts (exports), softphone-intents.service.ts
(provider option + providerForIntent + provider in the result),
softphone-dialplan.controller.ts (defer non-BulkVS intents),
softphone-cdr.service.ts (provider-aware row + event),
softphone-diagnostics.service.ts (switchState), softphone-dialplan.test.ts (fixture)}`,
`apps/fs-agent/src/{config,main,bridge,esl-client}.ts`, `apps/fs-agent/tsconfig.json`,
`apps/web/src/{app.tsx,components/require-auth.tsx,softphone/lib/sip-transport.ts}`,
`packages/shared/src/{index.ts,events/index.ts}`,
`infra/freeswitch/conf/{vars.xml,autoload_configs/acl.conf.xml,autoload_configs/xml_curl.conf.xml}`,
`infra/freeswitch/scripts/entrypoint.sh`, `infra/compose/docker-compose.yml`,
`.env.example`.

No Twilio, SignalWire or BulkVS source file was modified except the four shared
softphone seams listed above, each of which preserves existing behaviour and is pinned
by a test.

## 4. Database migration

`20261209120000_pstn_voipms_telnyx` — applied to the production schema (`pstn`).
Contents: `ALTER TYPE "TelephonyProvider" ADD VALUE 'VOIPMS'` and `'TELNYX'`; two
nullable/defaulted columns on `softphone_calls` (`price_micros`, `price_currency`);
seven on `softphone_numbers` (`capabilities_mms`, `sms_enabled`, `provider_number_id`,
`provider_account_id`, `provider_routing`, `provider_metadata`, `last_synced_at`) plus
`@@unique([provider, providerNumberId])`; two new tables `softphone_messages`,
`pstn_webhook_events`. No DROP, no `NOT NULL` without a default, no change to an
existing column's meaning.

## 5. New API endpoints

VoIP.ms: `GET /api/voipms/{health,diagnostics,bootstrap,numbers,numbers/:id,calls,
calls/:id,messages,conversations,conversations/:key,recordings,
recordings/:id/media}`, `POST /api/voipms/{numbers/sync,calls/prepare,
calls/:id/{hangup,hold,resume,dtmf,claim,decline},messages,
conversations/:key/read,device/credentials}`, `PATCH /api/voipms/numbers/:id`.
Telnyx: the same set under `/api/telnyx`.

Webhooks (outside the `/api` prefix): `GET|POST /webhooks/voipms/message`,
`GET /webhooks/voipms/ping`, `POST /webhooks/telnyx/message`,
`GET /webhooks/telnyx/ping`.

Health: `GET /api/health/{voipms,telnyx,freeswitch}` (public, status words only;
`/api/health/twilio` untouched).

FreeSWITCH-facing: `POST /api/pstn/dialplan` (HTTP Basic with the existing
`FREESWITCH_XML_CURL_SECRET`).

**No originate endpoint exists.** Outbound authorization is the intent + dialplan path;
a server-side originate would be an unrestricted call-control surface behind one JWT.

## 6. New React routes

`/voipms` → `dashboard | numbers | numbers/:numberId | dial | calls | messages |
settings | diagnostics`; the same under `/telnyx`. Both are code-split lazy entries and
are exempted from the `experience` redirect in `RequireAuth`.

## 7. FreeSWITCH configuration added

`voipms_carrier` (:5062) and `telnyx_carrier` (:5064) Sofia profiles, each with its own
gateway (`voipms_gateway`, `telnyx_gateway`), inbound ACL list and dialplan context;
`pstn_carrier_refusal.xml` (static contexts that refuse and never bridge); a
`dialplan_pstn` xml_curl binding; two ACL lists; entrypoint rendering of 20 new
preprocessor variables with validation; the entrypoint bind-mounted so a config change
needs no image rebuild; `nft` rules for 5062/5064 (live and persisted).

## 8. WSS and ESL results

- WSS TLS: `sip.bestsoftphone.site:7443`, Let's Encrypt, CN=SAN match, expires
  2027-03-07 — **live**.
- CSP already allowed that origin, so **no CSP change was required** and no wildcard
  was added — **live** (deployed header inspected).
- Four Sofia profiles `RUNNING`; `mod_xml_curl` loaded both dialplan bindings — **live**.
- fs-agent: container up, ESL authenticated, subscribed, posting status — **live**.
  `{version: 1.11.4-release+git~…, gateways: {bulkvs: NOREG, telnyx_gateway: REGED,
voipms_gateway: NOREG}, registrations: 0, activeCalls: 0}` — **live**.

## 9. VoIP.ms gateway status

**`State REGED`, `Status UP`, `PingState 1/1/1`** against `amsterdam.voip.ms`, user
`544413_alkheder` — **live**. Achieved in this round: the REST API revealed the
subaccount's password (it equals `VOIP_MS_API_PASSWORD`, 18 alphanumeric characters),
the subaccount (`id 867983`) reports `auth_type` password, codecs `ulaw;g729`
(G.711u — matches `carrier_codec_prefs=PCMU`), `lock_international=1`, caller ID
`4367763974041`, and no POP restriction, so the gateway registers at the EU POP nearest
the server.

Getting there required fixing a defect in this work's own FreeSWITCH config
(§4, defect 5).

## 10. Telnyx gateway status

`State REGED`, `Status UP`, `PingState 1/1/1` against `sip.telnyx.com` — **live**.
The credential connection `3109936299235083603` was given SIP user `pstnfs01` and a
generated password, and the outbound voice profile `3109936319736841559` (**service
plan global, destinations US/CA**) is now assigned (`connections_count` 1) — **live**.

## 11. Number inventory and routing

VoIP.ms: **0 numbers.** The API answers `no_did` ("There are no DIDs") and the balance
is `0.000000` — **live**. Nothing to present as caller ID and nothing to receive on.
Telnyx: **0 numbers on the account** — **live**. Both health checks report `no_numbers`.

Neither account can complete a PSTN call in this state regardless of the code, and this
work does not buy numbers or add funds.

## 12. Required environment variable names (values never recorded)

API: `VOIP_MS_API_USERNAME`, `VOIP_MS_API_PASSWORD`, `VOIP_MS_WEBHOOK_SECRET`,
`TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY` (or `TELNYX_WEBHOOK_PUBLIC_KEY`),
`TELNYX_CONNECTION_ID`, `TELNYX_OUTBOUND_VOICE_PROFILE_ID`,
`TELNYX_MESSAGING_PROFILE_ID`, `PSTN_VOIPMS_ENABLED`, `PSTN_TELNYX_ENABLED`,
`PSTN_VOIPMS_ALLOW_INTERNATIONAL`, `PSTN_TELNYX_ALLOW_INTERNATIONAL`,
`PSTN_PERMITTED_COUNTRY_CODES`, `PSTN_MAX_CALL_MINUTES`, `PSTN_MAX_CONCURRENT_CALLS`,
`PSTN_MAX_DAILY_MINUTES`, `PSTN_INBOUND_RING_SECONDS`.

FreeSWITCH host: `VOIPMS_SIP_USERNAME`, `VOIPMS_SIP_PASSWORD`, `VOIPMS_SIP_POP`,
`VOIPMS_IP_1..4`, `TELNYX_SIP_USERNAME`, `TELNYX_SIP_PASSWORD`, `TELNYX_SIP_PROXY`,
`TELNYX_IP_1..4`.

## 13. Webhook URLs to configure

| Provider | URL                                                                     |
| -------- | ----------------------------------------------------------------------- |
| Telnyx   | `https://api.bestsoftphone.site/webhooks/telnyx/message`                |
| VoIP.ms  | `https://api.bestsoftphone.site/webhooks/voipms/message?token=<secret>` |

## 14. Provider-side configuration still required (manual)

**A. VoIP.ms REST API.** Credentials are valid but the caller IP is not allow-listed
(`ip_not_enabled`, observed live). Add the API egress address — `GET /api/voipms/health`
does not invent one; `getIP` reports it and the diagnostics page shows it — then set
`VOIP_MS_API_USERNAME` on the API.

**B. VoIP.ms SIP subaccount.** Supply username `544413_alkheder`, its password and the
POP hostname; ensure the DID routing points at that subaccount at that POP.

**C. Telnyx numbers.** Buy or assign at least one number to connection
`3109936299235083603`, then press _Sync numbers_.

**D. Fly secrets.** `VOIP_MS_API_USERNAME` and `TELNYX_API_KEY` are **missing in
production**: `/api/health/voipms` and `/api/health/telnyx` both return
`not_configured` (observed live). Exact commands in `docs/pstn/00-ENVIRONMENT.md`.

## 15. Build and CI results

- `pnpm typecheck` — all four packages pass.
- `pnpm lint` (`--max-warnings=0`) — passes.
- `apps/api` `nest build` — passes (webpack, 75 s).
- `apps/web` `vite build` — passes; emits `pstn-app` (85 kB) and separate
  `voipms-app`/`telnyx-app` entries.
- `apps/fs-agent` build + Docker image build — passes (after the tsconfig fix).
- CI run `48200683887` — **success** (install → prisma → typecheck → lint → test →
  build → deploy API to Fly).
- Cloudflare Pages `pstn-twilio-web` — deployed commit `0b8e570`, stage
  `deploy/success`.

One deploy failure was caused by this work and fixed: the first deploy crashed at boot
because `PstnModule` injected four services `SoftphoneModule` did not export. Commit
`ffdd80f` exports them; the built API was then booted locally to
`Nest application successfully started` before pushing.

## 16. Automated test results

| Suite                  | Result                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| API                    | **774 passed** (65 files)                                                                       |
| Web                    | **467 passed** + 6 new (`pstn-api.test.ts`)                                                     |
| Shared                 | **243 passed** + 12 new (`pstn-policy.test.ts`)                                                 |
| fs-agent               | **58 passed** (was 45; +13 for the ESL fixes)                                                   |
| New API provider tests | **41 passed** (`pstn-dialplan.xml`, `pstn-isolation`, `voipms-api.client`, `telnyx-api.client`) |

No existing test was weakened or removed. One fixture gained `provider: 'BULKVS'`
because the authorization result now reports the provider; that fixture is what pins
the BulkVS dialplan XML as unchanged.

## 17–19. Inbound PSTN, outbound PSTN, audio verification

**NOT RUN.** Blocked by §14 A–C: VoIP.ms cannot register without a subaccount, and the
Telnyx account has no number to present as caller ID or to receive on. No call was
placed, no audio was measured, and nothing in this report claims otherwise. The
plumbing that _can_ be exercised without a carrier was exercised: the dialplan binding
answered three live lookups with `<result status="not found"/>` (unknown DID, unknown
intent, malformed intent) — **live**, fail-closed.

## 20. Recording and messaging

Recording metadata, provider-scoped listing and authenticated R2 playback are
**implemented**. No recording has been produced: the bridge reports _R2 is not
configured_ on the host, so the spool is never uploaded. Messaging is **implemented**
(send, receive, threads, unread, delivery status, per-provider dedupe); it cannot run
for either carrier — VoIP.ms SMS needs the API, Telnyx has no messaging profile.
Message send/receive paths are **mocked** in unit tests only.

## 21. Twilio regression

No Twilio file, route, webhook, credential, number mapping or environment variable was
changed. The API suite (which includes `twilio-preservation.test.ts` asserting the
`WebhookProvider` enum, the `webhooks/(.*)` exclusion and the Twilio webhook paths)
passes. Separate pre-existing condition, observed but **not caused by this work**: the
Twilio account reports _status 4 — not active_ at boot, so `/api/health/twilio`
returns `down`. That was already the case before the change (`/api/health/twilio`
returned `down` at 23:25, before any edit).

## 22. SignalWire regression

Untouched: no file under `apps/api/src/signalwire/` or `apps/web/src/signalwire/` was
modified, `signalwire-preservation.test.ts` passes (it asserts that `app.module.ts`
mentions no SignalWire symbol), and its host `2.31.101.163` was not accessed. Its
dedicated FreeSWITCH, coturn and gateway are separate.

## 23. BulkVS regression

Configuration untouched: the `external` profile, `bulkvs` gateway, `trusted-carriers`
ACL, existing dialplan files, credentials and host secrets were not edited. Two
changes affect its _runtime_ and both are fixes to previously broken paths:

1. the bridge agent is now deployed (it was not running at all), so BulkVS call events
   and call-control commands work for the first time;
2. the ESL reply parser now reads `api/response` bodies, so `uuid_kill`/`uuid_hold`/
   `uuid_send_dtmf` and the status panel report real results instead of empty strings.

Both are recorded in `docs/pstn/02-STATUS.md` §4 with the live evidence.

## 24. Deployment status

API: deployed to Fly by CI from `0b8e570`; `/api/health` → `ok`, every new route
answers `401` unauthenticated (present, guarded), `/api/pstn/dialplan` performs a real
authenticated lookup, both webhooks reject invalid requests. Web: Cloudflare Pages
`pstn-twilio-web` at commit `0b8e570`; a real Chromium loaded `/voipms`, `/telnyx` and
`/voipms/diagnostics`, each redirected to `/login` with **0 console errors**. No server
secret appears in the deployed bundle (checked for all five names).

## 25. Remaining limitations

- Real PSTN calls **not tested** for either carrier (§17–19).
- No voicemail for the new carriers; an inbound call with no registered device is
  recorded `NO_ANSWER` and refused.
- Recording files will not appear until the host's R2 variables are complete.
- Inbound SMS is implemented but unverified live for both carriers.
- The portal pages beyond the login redirect were not exercised in a signed-in browser
  session (no credentials were available); their data paths are covered by unit tests.
- `pstn-webhooks.controller` GET/POST both accept the secret from a query parameter or
  `x-voipms-secret` header; VoIP.ms does not sign bodies, which is why the URL secret
  exists.
- The `app.test.tsx` routing test is flaky under the default reporter (pre-existing).

## 26. Rollback

```bash
# FreeSWITCH host — restore config, firewall, env; no data loss
cd /opt/softphone/infra/compose
tar xzf /root/pstn-providers-backup-20261209-005016/softphone-config.tar.gz -C /opt/softphone
cp /root/pstn-providers-backup-20261209-005016/{compose.env,nftables.conf,docker-compose.yml} /tmp/
cp /tmp/compose.env .env && cp /tmp/docker-compose.yml .
nft delete rule inet softphone input udp dport 5062   # and 5064, and both tcp rules
docker compose up -d --force-recreate freeswitch fs-agent
```

```bash
# API + web — revert the three commits and let CI redeploy
git revert --no-edit 0b8e570 ffdd80f f7a3422 && git push origin main
```

The migration can stay applied: the enum members and nullable columns are inert once
the code is gone. Emergency stop without a deploy: set `PSTN_VOIPMS_ENABLED=false` /
`PSTN_TELNYX_ENABLED=false` and restart the API.
