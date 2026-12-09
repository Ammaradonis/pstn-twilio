# VoIP.ms + Telnyx — status, tests and blockers

Written 2026-12-09. Every line states which of these it is:

- **implemented** — code exists and its tests pass.
- **configured** — a live system was changed and the change was observed.
- **mocked** — exercised against a fixture, not the real provider.
- **live** — exercised against the real provider / switch.
- **manual** — needs a human with portal access.

---

## 1. Short version

Both softphones are implemented end to end and deployed. The **FreeSWITCH side is
live and verified**: two new carrier profiles, two independent gateways, the Telnyx
trunk is **registered against sip.telnyx.com**, the bridge agent is running and
reporting all three gateways, and the browser SIP profile is unchanged and shared.

**No real PSTN call has been placed through either carrier**, and after finishing the
provider-side configuration the reason is now account provisioning, not credentials:

1. **VoIP.ms** — the REST API authenticates (`getBalance` → `success`) and the gateway is
   **REGED** on `amsterdam.voip.ms`. But the account has **no DIDs** (`getDIDsInfo` →
   `no_did`) and a **zero balance** (`current_balance: 0.000000`). Nothing to call from,
   nothing to call in on, and no funds to bill against.
2. **Telnyx** — the trunk is **REGED** with an outbound voice profile assigned, but the
   account has **zero phone numbers**, so there is no caller ID it owns and no inbound DID.

Both are purchases. Nothing here buys numbers or adds funds.

---

## 2. What is live and verified in production

| Check                             | Result                                                                                                                                                             | Kind |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| FreeSWITCH profiles               | `external`, `voipms_carrier` (:5062), `telnyx_carrier` (:5064), `internal` all `RUNNING`                                                                           | live |
| `telnyx_gateway`                  | `State REGED`, `Status UP`, `PingState 1/1/1` against `sip.telnyx.com`                                                                                             | live |
| `voipms_gateway`                  | **`State REGED`, `Status UP`, `PingState 1/1/1`** against `amsterdam.voip.ms`, user `544413_alkheder`                                                              | live |
| `bulkvs` gateway                  | `NOREG` (IP-authenticated trunk, its normal state) — **unchanged**                                                                                                 | live |
| Dialplan contexts                 | `voipms-carrier`, `telnyx-carrier`, `softphone-internal`, `softphone-carrier` all present                                                                          | live |
| `mod_xml_curl` bindings           | `dialplan_pstn` then `dialplan`, both loaded                                                                                                                       | live |
| fs-agent                          | container up, ESL authenticated, subscribed, 58 unit tests pass                                                                                                    | live |
| Bridge status                     | `version 1.11.4-release+git~...`, `gateways {bulkvs: NOREG, telnyx_gateway: REGED, voipms_gateway: REGED}`, `registrations 0`, `activeCalls 0`                     | live |
| Telnyx SIP connection             | credential connection “Forward Only” active, SIP user `pstnfs01` set, **outbound voice profile assigned** (`connections_count` 1)                                  | live |
| Telnyx API                        | key authenticates, balance $10.00 USD, 0 numbers, 0 messaging profiles                                                                                             | live |
| VoIP.ms API                       | **authenticating**: `getBalance` -> `success`, balance **0.000000**; `getDIDsInfo` -> **`no_did`** ("There are no DIDs")                                           | live |
| Browser SIP registration (portal) | **`show registrations` on the switch: `sp_UZUJKUKV27RGSY3TSPEQ`, realm `softphone.internal`, contact over `transport=wss`** from a real Chromium running `/voipms` | live |
| Portal UI (authenticated)         | `/voipms/diagnostics` rendered with the real checks; header showed **Registered**; 0 console errors                                                                | live |
| Carrier API deployment | **`pstn-providers-api`** (`goftheweek`, 1 machine) at `https://pstn-api.bestsoftphone.site`, Let's Encrypt cert active; the two portals talk only to it | live |
| Telnyx API from that deployment | **authenticated**: "Telnyx accepted the API key (available credit 9.91 USD)"; `POST /api/telnyx/numbers/sync` ran for real, `discovered: 0` | live |
| VoIP.ms API from that deployment | credentials accepted, **IP not allow-listed**: diagnostics name `152.233.97.155` and the portal page to add it; `sync` returns `skipped: true` with that exact reason | live |
| Database migration                | `20261209120000_pstn_voipms_telnyx` applied to the production schema                                                                                               | live |

---

## 3. What is implemented and unit-tested

| Area                                                                                                                         | Tests                                                               |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Destination policy (emergency, premium, NANPA, international, trunk-prefix)                                                  | `packages/shared/src/pstn/pstn-policy.test.ts` (12)                 |
| Dialplan XML: gateway per provider, anchored destination, injection refusal                                                  | `apps/api/src/providers/pstn-dialplan.xml.test.ts` (14)             |
| Provider isolation, idempotent DID sync, no cross-provider overwrite                                                         | `apps/api/src/providers/pstn-isolation.test.ts` (10)                |
| VoIP.ms client: status envelope, `no_did`, `ip_not_enabled`, credential redaction                                            | `apps/api/src/providers/voipms/voipms-api.client.test.ts` (11)      |
| Telnyx client: capability mapping, 401 mapping, **real Ed25519 webhook verification** (valid, tampered, replayed, wrong key) | `apps/api/src/providers/telnyx/telnyx-api.client.test.ts` (10)      |
| Portal API client: path namespacing, bearer token, key encoding                                                              | `apps/web/src/pstn/lib/pstn-api.test.ts` (6)                        |
| ESL reply parsing (`api/response` body, version, gateway state vs PingState, registrations)                                  | `apps/fs-agent/src/esl-client.test.ts` (5), `esl-parse.test.ts` (8) |

Regression: the existing suites all still pass — API **733 passed**, web **467
passed**, shared **243 passed**, fs-agent **58 passed**. No existing test was weakened
or removed; one fixture in `softphone-dialplan.test.ts` gained `provider: 'BULKVS'`
because the authorization result now reports the provider (that fixture is what pins
the BulkVS XML as unchanged).

---

## 4. Defects found in the existing bridge and fixed

Deploying the agent for the first time surfaced four defects that no unit test could
have caught, because the paths had never run against a real switch:

1. **The agent image could not build** — `apps/fs-agent/tsconfig.json` extended
   `../../tsconfig.base.json`, which is outside the Docker build context. Fixed by
   inlining the base options.
2. **Every `api` command returned an empty string.** FreeSWITCH answers `api …` with
   `Content-Type: api/response` and puts the result in the **body**, leaving
   `Reply-Text` off the frame; the parser only read `Reply-Text`. The status panel was
   therefore blank and every `uuid_kill`/`uuid_hold`/`uuid_send_dtmf` was reported as a
   failure even when it succeeded. Fixed in `esl-client.ts` (`replyTextFor`).
3. **Gateway state read `PingState`.** `/State\s+(\S+)/` matched inside `PingState`, so
   every gateway looked "up" with the ping triple as its state. Fixed with an anchored
   regex in `esl-parse.ts`.
4. **Version parsed as the word "Version"**, and registration counts always `null`.
   Both fixed and pinned in `esl-parse.ts` against the literal text the live switch
   printed.

5. **`vars.xml` overrode the generated VoIP.ms POP.** Two `<X-PRE-PROCESS cmd="set">`
   lines, described in their own comment as harmless fallbacks, redefined
   `voipms_sip_pop=voip.ms` and `telnyx_sip_proxy=sip.telnyx.com`. `vars_generated.xml`
   is included _first_, so the later definition wins: the rendered
   `amsterdam.voip.ms` became `voip.ms`, which is not a SIP POP but the website's
   Cloudflare edge (`172.64.151.154`), and the VoIP.ms trunk sat in `TRYING` forever.
   Removed. Telnyx was unaffected only because its fallback happened to equal the correct
   value. Found by reading `sofia status gateway` on the live switch; no test could see it.
   These fixes also correct the **existing BulkVS platform**, which was depending on the
   same code. That is a behaviour change to BulkVS in the sense that its call-control
   commands and status panel now work; it is not a change to its configuration, routing,
   credentials or data.

---

## 5. Requires manual action

### A. VoIP.ms account provisioning (blocks every VoIP.ms call) — NOT code

The API and the trunk are both live now (`getBalance` succeeds, `voipms_gateway` is
`REGED` on `amsterdam.voip.ms`). What the account does **not** have:

- **no DIDs** — `getDIDsInfo` answers `{"status":"no_did","message":"There are no DIDs"}`,
  so there is no number to present as caller ID and none to receive on;
- **a zero balance** — `getBalance` → `current_balance: "0.000000"`, so even an outbound
  call would be refused by the carrier.

Both are purchases. This work does not buy numbers or add funds, so the remaining step
is an operator action in the VoIP.ms portal: add credit and order at least one DID, then
press **Sync numbers** on `/voipms/numbers`.

The subaccount is already correct for FreeSWITCH: id 867983, password authentication,
codecs `ulaw;g729`, `lock_international=1`, and the gateway registers with it.

### B. VoIP.ms DID routing (after a DID exists)

Point the new DID's routing at subaccount `544413_alkheder` at `amsterdam.voip.ms` (the
POP the gateway registers to). No other subaccount was modified.

### C. Telnyx numbers (blocks every PSTN call)

The account has no phone numbers. Buy or assign at least one number in the Telnyx
portal and attach it to connection `3109936299235083603`; then press **Sync numbers**
on `/telnyx/numbers`. Nothing in this application purchases a number.

Until then: no caller ID exists for outbound, no DID exists for inbound, and the
Telnyx health check reports `no_numbers` — which is the truth, not a stub.

### D. Optional

- `TELNYX_WEBHOOK_PUBLIC_KEY` (or `TELNYX_PUBLIC_KEY`) must be the portal's Ed25519 key
  before inbound Telnyx webhooks are accepted; without it every webhook is refused.
- `VOIP_MS_WEBHOOK_SECRET` (≥24 chars) must be set and the same value put in the
  VoIP.ms portal's SMS callback URL: `https://api.bestsoftphone.site/webhooks/voipms/message?token=<secret>`.
- Telnyx messaging webhook URL: `https://api.bestsoftphone.site/webhooks/telnyx/message`.

---

## 6. What a real call test would need

With §5 A–C closed, the sequence is:

1. `/voipms/numbers` → **Sync numbers** → a DID appears with its capabilities.
2. `/voipms/dial` → select that DID → dial a controlled test number → confirm caller ID,
   two-way audio, DTMF, hold, hangup.
3. Call the DID from a mobile → the browser rings → answer → confirm audio.
4. `/voipms/diagnostics` → `voipms_gateway` `ok`, `registrations ≥ 1`.

The backend already exposes everything needed to check each step afterwards: the call
ledger, the FreeSWITCH event ledger, and the per-gateway state.

---

## 7. Known limitations

- **No voicemail for the new carriers.** The existing spool → R2 → confirm pipeline has
  a known key mismatch (recorded in `docs/softphone/`), so building voicemail on it
  would be building on a broken path. An inbound call with no registered device is
  recorded as `NO_ANSWER` and refused.
- **Recording storage is not configured on the host** (`R2_*` are present in the host
  `.env` but the agent reports R2 unconfigured). Recording metadata and the
  authenticated playback endpoint exist and are provider-scoped; no file will appear
  until the agent's R2 variables are complete.
- **Multi-device inbound** relies on every device having a live credential, which is the
  same model the existing platform uses. Push notifications are not implemented, so a
  backgrounded tab only rings while its WSS registration is alive.
- **The `app.test.tsx` routing test is flaky** under the default reporter (it passed on
  re-run and in the full suite). It predates this work and was not modified.
- **`Register` for the agent** is `docker compose` on the FreeSWITCH host; the Ansible
  unit template (`infra/hetzner/ansible/templates/fs-agent.service.j2`) still exists for
  a non-compose deployment and was not exercised here.
