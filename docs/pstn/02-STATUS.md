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

**No real PSTN call has been placed through either carrier**, for two reasons that are
not code defects:

1. **VoIP.ms** — the REST API credentials are correct, but the account has not
   allow-listed the caller's IP (`ip_not_enabled`), and the SIP subaccount credentials
   are not in the environment. Without them the gateway cannot register.
2. **Telnyx** — the account has **zero phone numbers**. Without a number there is no
   caller ID to present and no inbound DID to receive.

Neither was worked around by buying a number or by guessing credentials.

---

## 2. What is live and verified in production

| Check                   | Result                                                                                                                                       | Kind |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| FreeSWITCH profiles     | `external`, `voipms_carrier` (:5062), `telnyx_carrier` (:5064), `internal` all `RUNNING`                                                     | live |
| `telnyx_gateway`        | `State REGED`, `Status UP`, `PingState 1/1/1` against `sip.telnyx.com`                                                                       | live |
| `voipms_gateway`        | `State NOREG` — correct: no credentials configured yet, and `register=false` so it does not retry                                            | live |
| `bulkvs` gateway        | `NOREG` (IP-authenticated trunk, its normal state) — **unchanged**                                                                           | live |
| Dialplan contexts       | `voipms-carrier`, `telnyx-carrier`, `softphone-internal`, `softphone-carrier` all present                                                    | live |
| `mod_xml_curl` bindings | `dialplan_pstn` then `dialplan`, both loaded                                                                                                 | live |
| fs-agent                | container up, ESL authenticated, subscribed, 58 unit tests pass                                                                              | live |
| Bridge status           | `version 1.11.4-release+git~…`, `gateways {bulkvs: NOREG, telnyx_gateway: REGED, voipms_gateway: NOREG}`, `registrations 0`, `activeCalls 0` | live |
| Telnyx SIP connection   | credential connection “Forward Only” active, SIP user `pstnfs01` set, **outbound voice profile assigned** (`connections_count` 1)            | live |
| Telnyx API              | key authenticates, balance $10.00 USD, 0 numbers, 0 messaging profiles                                                                       | live |
| VoIP.ms API             | `invalid_credentials` before the email was known; `ip_not_enabled` with the real email ⇒ credentials valid, IP blocked                       | live |
| Database migration      | `20261209120000_pstn_voipms_telnyx` applied to the production schema                                                                         | live |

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

These fixes also correct the **existing BulkVS platform**, which was depending on the
same code. That is a behaviour change to BulkVS in the sense that its call-control
commands and status panel now work; it is not a change to its configuration, routing,
credentials or data.

---

## 5. Requires manual action

### A. VoIP.ms API (blocks DID inventory + SMS)

1. Portal → **Main Menu → SOAP and REST/JSON API**: confirm API access is enabled and
   the API password matches `VOIP_MS_API_PASSWORD`.
2. Add the API's egress address to the allow-list. The address is printed on
   `GET /api/voipms/diagnostics` (it calls `getIP`), or run it by hand:
   `https://voip.ms/api/v1/rest.php?api_username=<email>&api_password=<pw>&method=getIP`
3. Set `VOIP_MS_API_USERNAME` (the account email) on the API. Until then the health
   check says exactly that.

### B. VoIP.ms SIP subaccount (blocks the voice path)

Needed on the FreeSWITCH host, in `/opt/softphone/infra/compose/.env`:

```
VOIPMS_SIP_USERNAME=544413_alkheder
VOIPMS_SIP_PASSWORD=<the subaccount password>
VOIPMS_SIP_POP=<the POP the DIDs are registered on>
```

Then `docker compose up -d --force-recreate freeswitch` and confirm
`fs_cli -x "sofia status gateway voipms_gateway"` reports `REGED`.
Choose a subaccount whose **device type** is a PBX/SIP device, and make sure the DID's
routing points at that subaccount at the same POP.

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
