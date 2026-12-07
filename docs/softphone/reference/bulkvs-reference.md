# BulkVS (Bulk Solutions, LLC) — Factual Carrier Reference

**Accessed:** 2026-12-06 · **Method:** direct fetches of bulkvs.com FAQ/service pages + the portal's machine-readable OpenAPI.
**Doc-source caveat:** `docs.bulkvs.com` failed to resolve/fetch (two attempts, `TypeError: fetch failed`). The operative public documentation is (a) `www.bulkvs.com/faqs/*`, (b) `portal.bulkvs.com/api/v1.0/openapi` (OpenAPI 3.0.0, spec version 1.0.05), (c) `portal.bulkvs.com/api/v1.0/documentation` — which is a JS SPA that returns only a page title to any non-browser fetch, so it cannot be quoted. Gaps are marked **[NOT DOCUMENTED]** rather than guessed.

---

## 1. SIP trunking authentication model — both, selectable per trunk group

BulkVS supports **two independent trunk-group types**, chosen at creation time:

| Type              | API call                                                        | Credential                                                                            |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| IP authentication | `PUT /api/v1.0/trunkGroups` ("Trunk Group - IP Authentication") | source IP allowlist only, no secret                                                   |
| SIP registration  | `POST /api/v1.0/trunkGroups` ("Trunk Group - SIP Registration") | `TrunkGroup` name **is** the SIP auth username + `Password` (auto-generated if blank) |
| Twilio BYOC       | `POST /api/v1.0/twilio`                                         | returns a `Token` used for outbound calls from Twilio                                 |

[VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]

**Trunk Group concept: yes**, first-class. A trunk group carries `Description`, `Primary`/`Secondary` target (IP, SRV, or `host:port`), `SIP Domain` ("FQDN to be presented to Primary/Secondary Host on RURI"), `MaxIn`/`MaxOut` ("up to Account Limit"), `DialPlan` (`E164 | 10DIGITS | 11DIGITS`), and `Verstat`/`Identity` booleans to receive decoded STIR/SHAKEN headers inbound. [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]

**What a customer configures (IP path):** Interconnection → Host - Add (source IP) → Interconnection → Trunk Group - Add → Inbound → DIDs - Manage (assign DID to trunk group) → wait 2–3 min for propagation to all SBC nodes. [VERIFIED - https://www.bulkvs.com/faqs/voice-inboundip.php · https://www.bulkvs.com/faqs/voice-outboundip.php]

**Registration path:** the customer's PBX/SBC must `REGISTER` to Bulk's SBCs **every 25 seconds or less**; a registration trunk delivers inbound calls only to the IP that last registered. No per-DID registration — one trunk group can own many numbers. [VERIFIED - https://www.bulkvs.com/livekit-registration-howto]

**Outbound signaling target:** `sip.bulkvs.com` (SRV recommended, explicit IPs as fallback). Request URIs: `1NXXNXXXXXX@sip.bulkvs.com` or `NXXNXXXXXX@sip.bulkvs.com`; emergency `911@sip.bulkvs.com`; E911 address check `922@sip.bulkvs.com`. [VERIFIED - https://www.bulkvs.com/faqs/voice-outboundip.php]

**Port/transport:** documented as **5060**; the newer integration guides say "5060 (UDP and TCP)". **No TLS/5061 is documented anywhere** — and `_sips._tcp.sip.bulkvs.com` has no SRV record while `_sip._udp` and `_sip._tcp` both do (all port 5060). [VERIFIED - https://www.bulkvs.com/livekit-ipbased-howto + DNS observation 2026-12-06]

---

## 2. Inbound SBC / signaling IPs — three FAQ pages disagree

- Outbound FAQ: `199.255.157.198`, `162.249.171.198`, `69.12.88.198`, `76.8.29.198` [VERIFIED - https://www.bulkvs.com/faqs/voice-outboundip.php]
- Inbound FAQ: `162.249.171.198`, `23.190.16.198`, `76.8.29.198` [VERIFIED - https://www.bulkvs.com/faqs/voice-inboundip.php]
- "What IPs do you send from / should I send to": the same three as inbound, and states outbound should go to those same IPs, SRV `sip.bulkvs.com` [VERIFIED - https://www.bulkvs.com/faqs/voice-ipaddress.php]

**Observation (2026-12-06, not documentation):** `_sip._udp/_sip._tcp.sip.bulkvs.com` → `nyc-198` = 162.249.171.198, `dal-198` = 76.8.29.198, `la-198` = 23.190.16.198, port 5060; `sip.bulkvs.com` A = 76.8.29.198; PTR of 199.255.157.198 = `ncs.bulkvs.com`; `stir.bulkvs.com` = 199.255.157.197 (adjacent /24). The two extra IPs on the outbound page are plausibly legacy/alternate SBCs not currently in SRV.

**Newest position:** the 2025-era LiveKit guides stop publishing the list and say "find IPs in our portal → interconnection guide → IP Based Authentication", making the portal authoritative. [VERIFIED - https://www.bulkvs.com/livekit-ipbased-howto]

**Media/RTP ranges: [NOT DOCUMENTED].** BulkVS publishes only signaling IPs and says only "please also white list the below IPs". No RTP/port range, no CIDR blocks, no SBC media subnet anywhere on bulkvs.com.

---

## 3. API authentication

- Base: `https://portal.bulkvs.com/api/v1.0/<endpoint>`; spec declares `servers: [{url: "/api/v1.0"}]` and **no `securitySchemes` at all** — auth is not described in the machine-readable spec. [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]
- Working third-party clients use **HTTP Basic** with the portal account's API username + key/password:
  - Apprise `bulkvs://` posts to `/api/v1.0/messageSend` with `auth=(user, password)` [VERIFIED (third-party) - https://raw.githubusercontent.com/caronc/apprise/master/apprise/plugins/bulkvs.py]
  - `bulkvs-ip-sync` Go client: "Auth is HTTP Basic (API username + key from the portal)" [VERIFIED (third-party) - https://pkg.go.dev/github.com/PrPlanIT/bulkvs-ip-sync/src/bulkvs]
- **Naming:** the only BulkVS-authored auth vocabulary I could retrieve is "`Username` — Primary Account Username" in `GET /accountDetail`. No "API Token"/"Secret" field names appear in anything fetchable. **Sub-users exist** with an Admin gate: `403 "Admin Permissiong Not Set"` (sic) and `/paymentHistory` "Requires Admin permission when called with a sub-user account". So multiple credentials exist, but a documented **"primary token vs other tokens" distinction is not published**. [VERIFIED spec text; terminology [NOT DOCUMENTED]]
- **Per-trunk credentials: no**, except in the SIP sense — a _registration_ trunk group gets a SIP digest username/password (its `TrunkGroup` name + `Password`). IP trunk groups carry no secret. API credentials are account-level. [VERIFIED - openapi]
- STIR/SHAKEN uses a separate host and `id`/`key` **query parameters**: `https://stir.bulkvs.com/stir/v1/signing?id=…&key=…`. [VERIFIED - https://www.bulkvs.com/faqs/stir-services.php]

---

## 4. Caller ID / From / PAI

Exact accepted From formats ("Caller ID in any other format will be rejected"):

| Format    | Example        |
| --------- | -------------- |
| 10 digits | `3109060901`   |
| 11 digits | `13109060901`  |
| E.164     | `+13109060901` |

[VERIFIED - https://www.bulkvs.com/faqs/voice-outboundip.php]

Additionally the number **must belong to the BulkVS account** or the INVITE is rejected. [VERIFIED - https://www.bulkvs.com/livekit-registration-howto · https://www.bulkvs.com/livekit-ipbased-howto]

So: **11-digit is not mandatory**; `+1` E.164 is explicitly accepted alongside 10-digit.

**P-Asserted-Identity: [NOT DOCUMENTED].** No BulkVS page or spec section mentions PAI, RPID, Privacy, or `Remote-Party-ID`. Any assertion that PAI must be `<sip:+1NXXNXXXXXX@https://bulkvs.com>` is unsupported — that string appears in no BulkVS source (it traces to an AI-generated internal note in this repo, `context-for-updates.txt`).

Inbound-to-you formatting: default `RURI 1NXXNXXXXXX`, overridable per trunk group via `DialPlan` (`E164 | 10DIGITS | 11DIGITS`) and `SIP Domain`. [VERIFIED - https://www.bulkvs.com/faqs/voice-inboundip.php · openapi]

---

## 5. STIR/SHAKEN

Hosted **STI-AS and STI-VS: yes**, as an HTTP JSON API.

- Signing: `POST https://stir.bulkvs.com/stir/v1/signing?id=(ID)&key=(KEY)` with `{"signingRequest":{"attest":"A","dest":{"tn":["+1…"]},"orig":{"tn":"+1…"},"iat":…,"origid":"…"}}` → returns the Identity header to place in your INVITE.
- Verification: `POST https://stir.bulkvs.com/stir/v1/verification?id=(ID)` with the received `identity` header → returns `attest`, `origid`, `ppt`, `verstat`, `fee`; failures return `reasoncode 438`, `verstat: TN-Validation-Failed`.

[VERIFIED - https://www.bulkvs.com/faqs/stir-services.php]

- Attestation levels A (full — provider knows customer **and** the TN), B (partial — knows customer, not TN source), C (gateway — originated but cannot authenticate source). [VERIFIED - https://www.bulkvs.com/stir-shaken-service]
- Credentials: `id` + `key`, issued by BulkVS. **How they're issued/provisioned is [NOT DOCUMENTED]** on the page.
- **Automatic signing of owned DIDs:** BulkVS states termination includes "all calls having STIR/SHAKEN enabled" [VERIFIED - https://www.bulkvs.com/voip-sip-trunking-service], which implies calls they originate on your account are signed — but **which attestation is applied to which traffic, and what happens to unsigned/unverifiable calls, is [NOT DOCUMENTED]** (no blocking/spam-labelling policy published).
- Inbound: per-trunk `Verstat` (decoded) and `Identity` (raw header) toggles let you receive the results. [VERIFIED - openapi]

---

## 6. E911

- **Provisioning:** portal, or API — `POST /api/v1.0/validateAddress` (geocode → `AddressID`, status `GEOCODED` or `INVALID ADDRESS`), then `POST /api/v1.0/e911Record` with TN, AddressID, caller name (**max 20 chars**), and an SMS notification list. `GET` / `DELETE /e911Record` also exist. [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]
- **Cost:** $0.49 per number per month; US + Canadian access; free address updates; SMS and webhook notifications at no charge; Kari's Law support. [VERIFIED - https://www.bulkvs.com/ · https://www.bulkvs.com/enhanced-911-service]
- **Test numbers:** `922@sip.bulkvs.com` is the documented preference ("will verify your Caller ID number and the address that would be used in case of a real emergency call"); the live-call script and scheduling guidance are on the same page. `933@sip.bulkvs.com` appears **only** in the newer LiveKit guides, listed as an alternative to 922. `911@sip.bulkvs.com` for real emergencies. [VERIFIED - https://www.bulkvs.com/faqs/911-testing.php · https://www.bulkvs.com/faqs/voice-outboundip.php · https://www.bulkvs.com/livekit-ipbased-howto (933)]
- **Dispatchable location:** BulkVS's documented mechanism is **Dynamic E911** — provision one number and send the room/suite in a SIP header `X-ng911: Room 1001`; the PSAP sees the number plus street address plus room. Explicitly positioned as Ray Baum's Act dispatchable-location compliance. [VERIFIED - https://www.bulkvs.com/enhanced-911-service]
- Any further ALI requirements (e.g. mandatory suite for MLTS): **[NOT DOCUMENTED]**.

---

## 7. Coverage, rates, billing increment

- **Origination (inbound): US + Canada. Termination (outbound): "North American dialing plan (1+)"** — NANP only. [VERIFIED - https://www.bulkvs.com/faqs/voice-countries.php]
- **No** published international destination list, international rate table, or premium-rate/non-NANP policy. Treat non-NANP as unsupported. [NOT DOCUMENTED] The pricing tile independently says outbound is "Access to North America 1+ Only".
- Published rates (homepage pricing, accessed 2026-12-06) [VERIFIED - https://www.bulkvs.com/]:

| Item                       | Rate                                            |
| -------------------------- | ----------------------------------------------- |
| Outbound calls (US/CA, 1+) | $0.004 / min (T.38 fax, RFC2833 or inband DTMF) |
| Inbound voice              | $0.0003 / min + $0.06 MRC                       |
| Inbound toll-free          | $0.0055 / min + $0.14 MRC                       |
| Outbound toll-free         | BulkVS pays $0.0012–$0.0020 / min               |
| E911                       | $0.49 / number / month                          |
| CNAM                       | $0.002 / query                                  |
| SMS                        | $0.006 outbound / $0.003 inbound                |

- **Per-minute billing increment and minimum duration for US termination: [NOT DOCUMENTED].** No BulkVS page states an increment (no "6-second", "60-second", or minimum-duration language anywhere I could retrieve). CDRs expose `durationSecs`, `perMinute`, and `amount`, so the effective increment is only observable from your own CDRs. **Claims of "6/6 billing" are unverified.**

---

## 8. Number ownership / DID provisioning

**Process:** portal `Inbound → DIDs` (search inventory, order), or API: `GET /exchanges?Search=631` (NPAs/NPANXXs with inventory counts) → `GET /orderTn?Npa=…&Nxx=…` (available TNs, each with `Per Minute Rate`, `Mrc`, `Nrc`) → `GET /tnRecord` (routing: trunk group, custom URI, call forward, PSTN failover; messaging/CNAM flags) → update/`DELETE`. [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]

**Port-in:** portal `Inbound → DID – Port in`, LNP team handles; typically **4–7 business days**; US ports free for ~99% of cases, Canada has a per-number charge. [VERIFIED - https://www.bulkvs.com/faqs/voice-porting.php · https://www.bulkvs.com/faq-voice.php]

**Approx per-number cost:** OpenAPI examples show `Mrc: "0.05"`, `Nrc: "0.05"`, `Per Minute Rate: "0.0003"` (these are _examples_, not a quoted tariff); the pricing page states $0.06 MRC inbound. Practical figure: **~$0.05–0.06/month per DID + ~$0.05 setup, $0.0003/min inbound, $0.004/min outbound** (source: bulkvs.com pricing + OpenAPI examples, accessed 2026-12-06). Exact per-rate-center termination tables are **not public** — they appear in the portal after login.

---

## 9. Codecs and DTMF

- **Supported codecs: G.711u (PCMU), G.729a, T.38 (pass-through where available).** [VERIFIED - https://www.bulkvs.com/faqs/voice-outboundip.php · https://www.bulkvs.com/faqs/voice-inboundip.php · https://www.bulkvs.com/faqs/voice-outboundip.php]
- **DTMF: RFC2833 and inband (G.711u).** [VERIFIED - same pages; homepage repeats "RFC2833 or Inband for DTMF"]
- **G.711a (PCMA) and Opus: not listed anywhere. [NOT DOCUMENTED]** — do not assume; PCMA in particular is absent even though it is the natural European pair to PCMU. G.729a on your side requires a licensed codec implementation.

---

## 10. CDR / billing records

- **CDR API:** `GET /api/v1.0/voice?Type=outbound|inbound|e911|8xx|8yy|all&Start=…&End=…` → per call: `callStart`, `durationSecs`, `callSource`, `callDestination`, `CallID`, `perMinute`, `amount`, `callType`, `RemoteIP`, `trunkGroup`, and `tag` (contents of the `X-Tag` header — usable for per-tenant tagging). [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]
- **Messaging records:** `GET /mdr?Type=sms|mms&Start&End`. **Billing:** `GET /paymentHistory` (last 100 payments), `POST /paymentAdd`, `GET /accountDetail` (balance, low-balance threshold, per-service enable flags). [VERIFIED - same spec]
- **Portal:** pricing page advertises "Usage Statistics · Call Detail Records". [VERIFIED - https://www.bulkvs.com/]
- **Rate limits: [NOT DOCUMENTED].** No `429` response, no quota headers, and no requests/second language in the spec (only 400/403/404/409/412/503). Only hard caps found: `e911Record` `Limit` max **10000**, and `portTn` default window **90 days**.

---

## 11. Concurrency / CPS / new-account restrictions

- **Per-IP `MaxOut`** and **per-trunk `MaxIn`/`MaxOut`** are documented, each "up to Account Limit"; the account-level ceiling itself is a portal setting and is **not published**. [VERIFIED - https://portal.bulkvs.com/api/v1.0/openapi]
- **CPS: [NOT DOCUMENTED]** — no calls-per-second figure anywhere.
- **New-account restrictions: [NOT DOCUMENTED]** as a schedule. The practical gate is prepaid balance + per-service enablement: nearly every endpoint returns `403 — "Insufficient funds or service not enabled"`. [VERIFIED - spec response tables]
- Registration refresh requirement: **≤ 25 seconds**, or inbound stops landing. [VERIFIED - https://www.bulkvs.com/livekit-registration-howto]

---

## "BULKVS_PRIMARY_TOKEN" — not a BulkVS term

**Verdict: invented by an integration, not issued by BulkVS. It is not a SIP password.**

- Zero web hits for the literal string; absent from every BulkVS page, FAQ, and the OpenAPI spec; absent from this repo's code. [VERIFIED absence]
- BulkVS's nearest real concept is the **"Primary Account Username"** returned by `/accountDetail`, paired with an account API key/password used for HTTP Basic. A SIP password is a different object entirely: the `Password` on a _SIP Registration_ trunk group.
- So an env var named `BULKVS_PRIMARY_TOKEN` almost certainly holds the **account API credential** (Basic-auth username/password pair), and should not be reused as a SIP digest password.

---

## Documentation-quality flags (read before trusting any secondary guide)

1. `www.bulkvs.com/faqs/api-type.php` still says BulkVS "provides a SOAP/XML API and in the future we plan to add a rest API" — flatly contradicted by the live REST v1.0 OpenAPI. **Stale.**
2. Three FAQ pages give **three different** signaling-IP lists (§2); the newest guides defer to the portal instead of publishing IPs.
3. `docs.bulkvs.com` was unreachable — treat "official docs site" claims with caution.
4. `933` appears only in the LiveKit guides, not in the E911 FAQ.
5. `911-test.php` (an FAQ URL listed on the site) serves the _countries_ FAQ content — the live-911-test instructions actually live at `911-testing.php`.
