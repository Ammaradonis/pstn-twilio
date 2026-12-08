# 11 — Final report

Date: 2026-12-08, updated 20:35 UTC after the approved bring-up (A-1…A-4, A-7…A-10) and the first
answered PSTN call. Phase 0 (audit) and Phase 1 (foundation) are in commit `fa80d67`; the
hang-up and audio-report fixes are in `0e1448a`. The platform is **deployed and enabled**.
Gate-by-gate evidence: [10-GATES](10-GATES.md). Approvals: [06-APPROVALS](06-APPROVALS.md).

## A. Architecture (as deployed)

- **Service boundaries.** A separate NestJS process (`signalwire-main.ts` → `SignalwireAppModule`,
  own bundle) in its own Fly app `pstn-signalwire-api` (a **separate Fly account**, org
  `goftheweek`; 1 shared-cpu-1x 512 MB machine in iad). A separate host `pstn-signalwire-media`
  2.31.101.163 (Hetzner cx23, fsn1, Debian 13) runs FreeSWITCH 1.11.4, coturn and the host agent
  (compose project `pstn-signalwire`). The web area `/signalwire/*` is code-split, with its own
  HTTP client, SIP stack (JsSIP over WSS) and Socket.IO namespace `/signalwire`.
- **DNS (created, DNS-only).** `signalwire-api.bestsoftphone.site` A + AAAA → Fly;
  `sip-signalwire.` and `turn-signalwire.bestsoftphone.site` A → 2.31.101.163. TLS: Fly certificate
  for the API; Let's Encrypt on the host, with an hourly renew/reload timer.
- **Network.** nftables `table inet signalwire`, policy drop: 22 from the admin CIDR, 7443/tcp (WSS),
  20000–20200/udp (RTP), 3478 udp/tcp + 5349/tcp (TURN), 49300–49400/udp (relays). The Hetzner
  firewall `pstn-signalwire-fw` mirrors it. The carrier trunk is an outbound TLS registration.
  Since 2026-12-08 20:05 UTC, 5093/tcp (the gateway's TLS Contact) also admits **SignalWire's
  signalling addresses only** (set `signalwire_sip4`, refreshed from DNS every 15 min), so
  SignalWire's in-dialog BYE arrives directly. Event Socket is loopback-only. An external probe
  (before 20:05) found 5090/5092/5093/8021 closed and 7443/3478/5349/22 open.
- **Database.** Same Supabase server, schema `pstn`: 15 `signalwire_*` tables + 4 enums
  (CREATE-only migration, no foreign key to existing tables). Reads `users` and
  `do_not_call_numbers` read-only.
- **Carrier integration.** Gateway `sw_main` registers over TLS with the SignalWire SIP endpoint
  `pstn-signalwire-main`, whose Send As is the verified caller ID …4041. SRTP is mandatory. The
  switch bridges `sofia/gateway/sw_main/+1…` only after the API consumes a single-use call intent
  (xml_curl dialplan binding); destinations are US/Canada only.
- **Authentication.** Users: the console JWT, verified read-only, + OWNER or a `signalwire_access`
  grant. Switch → API: HTTP Basic with a dedicated secret. SIP: per-device short-lived digest
  credentials served by the API's XML directory (A1 hash stored, never the password).
- **Media path.** Browser ⇄ (TURN if needed) ⇄ FreeSWITCH (DTLS-SRTP, opus) ⇄ SignalWire (TLS +
  SRTP) ⇄ PSTN.

Details: [01-ARCHITECTURE](01-ARCHITECTURE.md); as-built deviations: [07-RUNBOOK](07-RUNBOOK.md).

## B. Preservation proof

Inspected (read-only): the Twilio API entry points, modules, routes, env names, Prisma schema,
Socket.IO events, web Voice SDK runtime, CSP, Fly config and release command; the BulkVS host
(config tree, compose, nftables persisted + live, containers, sofia profiles, `bulkvs` gateway),
its repository tree and env names.

**No Twilio or BulkVS configuration, secret, resource or host was modified. The Twilio API
was, however, rebuilt and restarted twice by the repository's own CI** (next bullet).

- **Twilio, re-checked 2026-12-08 20:30 UTC.** `ci.yml` redeploys `pstn-twilio-api` on every push
  to `main` that touches its build inputs (`apps/api/`, `packages/shared/`, …). GitHub Actions had
  been assumed billing-locked, but it runs again. Two pushes that carried SignalWire code
  therefore redeployed it:
  - the owner's 19:16 push, which included `fa80d67`: deploy 19:18–19:22
  - `0e1448a` at 20:21: deploy 20:23–20:26

  Same machine, region and size; the **env hash and the 52-secret digest list are identical** to
  the pre-work snapshot. Image, instance and config hash changed with each deploy. Against the
  pre-work deploy (`dfe98ec`), the build inputs differ **only additively**:
  - SignalWire files
  - schema models
  - 3 scripts
  - `.dockerignore` lines
  - one `export` in shared

  `AppModule` imports nothing from SignalWire. The release command (`prisma migrate deploy`) had
  nothing new to apply, and the app started normally (health `ok`). No Twilio API write was made;
  the only Twilio calls were read-only GETs. Those show the **Twilio account itself is inactive**
  (20003, "status 4"). That is a Twilio account state, also seen 2026-11-28; this work did not
  cause it.

  To keep SignalWire pushes from rebuilding the Twilio API, `ci.yml`'s path filter could exclude
  SignalWire-only paths. That is a change to the Twilio pipeline, so it awaits the owner's OK.

- **BulkVS, re-checked 2026-12-08 20:30 UTC (read-only SSH).** FreeSWITCH conf-tree hash, compose
  hash, `/etc/nftables.conf` (hash; unchanged since 12-07 13:37), the live `inet softphone` table
  (stateless hash, 21 rules) and the containers (up 26 h) all match the baseline. Nothing was
  installed on that host; SignalWire runs on its own server.
- **Schema (A-1, applied 2026-12-08 ~10:30 UTC).** A read-only fingerprint of every existing object
  in `pstn` (47 tables incl. owner/ACL/RLS, 606 columns, 146 indexes, 94 constraints, 64 enum
  labels, 0 triggers) is identical before and after. Afterwards there were 15 `signalwire_*` tables
  and 4 enums, and `migrate status` reported "up to date".
- **Shared accounts.** The new server is in the same Hetzner project as the BulkVS host (the only
  project token available), but it shares no server, firewall, IP or volume with it. The 4 DNS
  records are new; no existing record changed.
- **Existing repository files** (9, in `fa80d67`), all additive except 3 single-line edits that
  append to a list:
  - `apps/api/package.json` (+3 scripts)
  - `apps/api/prisma/schema.prisma` (+365, after a marker)
  - `packages/shared/src/index.ts` (+3)
  - `apps/web/src/app.tsx` (+15, lazy route)
  - `apps/web/src/components/require-auth.tsx` (+5)
  - `.dockerignore` (+6, Terraform state never enters a build context)
  - `apps/web/public/_headers` and `deploy/cloudflare-pages/_headers` (3 origins appended to
    `connect-src`, A-8)
  - `eslint.config.js` (the SignalWire webpack config added to the existing Node-config list)

## C. Implementation

- **Files created** (commit `fa80d67`, 134 files, +15 767/−3):
  - `apps/api/src/signalwire/` (32 files)
  - `signalwire-main.ts`, `signalwire-app.module.ts`, `nest-cli.signalwire.json`,
    `webpack.signalwire.config.js`
  - migration `20261208120000_signalwire_platform`
  - `packages/shared/src/signalwire/` (7), `apps/web/src/signalwire/` (22)
  - `deploy/signalwire/` (3), `infra/signalwire/` (46), `docs/signalwire/` (10)
- **New services:**
  - running: SignalWire API (Fly)
  - on the host: FreeSWITCH, coturn and the host agent (heartbeats, command queue, CDR re-delivery)
- **New routes:**
  - web: `/signalwire/{dial,calls,contacts,recordings,voicemail,settings,diagnostics,owner}`
  - API: `/api/signalwire/*`, `/api/signalwire/admin/*`, `/api/signalwire/fs/*`
- **New tables:** 15, plus 4 enums.
- **New env names:** see 01-ARCHITECTURE. Operator secrets `SIGNALWIRE_FS_SHARED_SECRET` and
  `SIGNALWIRE_TURN_SECRET` are in root `.env` + env.txt, and `FLY_SIGNALWIRE_API_TOKEN` is in
  env.txt. All are gitignored.
- **Live configuration outside the repo (host only, never committed):**
  - `/opt/pstn-signalwire/signalwire.env` (0600)
  - `freeswitch/conf/gateways/sw_main.xml` (0640, holds the SIP endpoint password)
  - the rendered `turnserver.conf`
  - TLS material
- **Defects found and fixed in the live bring-up**, each with tests where code changed:
  - the web runtime's StrictMode double start revoked the registering credential (+2 tests)
  - `json_cdr` raw JSON was refused (`encode=true`; the stranded CDR was re-delivered)
  - a NANP-only caller-ID check refused the verified +43 caller ID (+4 tests)
  - CRLF checkouts broke the host scripts (`.gitattributes`)
  - missing `agent.pem` and DTLS `certs` dir
  - `caller-id-in-from`
  - nftables `flush ruleset`
  - a regex literal with irregular whitespace (lint)
- **Defects found on the first answered call (19:44) and fixed** (`0e1448a`, applied 20:05 UTC):
  - **far-end hang-up took ~4.7 s to reach the browser.** SignalWire sends the BYE to the gateway's
    Contact (5093/tcp), which no firewall admitted, so it fell back. Fix: 5093 admits SignalWire's
    addresses only, and the Contact names our certificate host. Confirmation pending on the next
    far-end hang-up (SIP trace on until 22:07 UTC)
  - **the browser's end-of-call audio report was all null.** It was read after JsSIP had closed
    the connection. Now sampled every 4 s during the call, with per-direction audio level and
    seconds (levels only) and the concealed share (+3 web, +2 runtime, +3 DTO, +1 infra tests)
  - Terraform would have **replaced the running media server** over a CRLF `user_data` diff;
    caught in the plan, now ignored (`lifecycle.ignore_changes`)

## D. Tests (actual results, 2026-12-08)

| Layer                                                | Result                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit + integration — API SignalWire (10 files)       | **94 passed** (crypto, XML, CDR, intents, calls, admin 4, HTTP e2e through the real module, infra-vs-API consistency incl. the 5093 allowlist, media DTO 3, preservation)                                                                                                                                                                                           |
| Unit — shared policy + state machine                 | **92 passed**; whole shared package **231/231**                                                                                                                                                                                                                                                                                                                     |
| Web — SignalWire transport, runtime, API client, CSP | **31 passed** (incl. 2 race tests, 2 end-of-call media tests, 3 media-summary tests) + CSP origins 9/9                                                                                                                                                                                                                                                              |
| Host agent (Python)                                  | **14 passed**                                                                                                                                                                                                                                                                                                                                                       |
| Full suites (Twilio + BulkVS + console + SignalWire) | API **733/733** (61 files); web **467/467** (43 files); typecheck clean (API, web); lint clean on every committed file                                                                                                                                                                                                                                              |
| **Live — page load (production)**                    | `https://bestsoftphone.site/signalwire` 200; CSP `connect-src` serves the 3 origins; 0 console errors in real Chromium                                                                                                                                                                                                                                              |
| **Live — registration**                              | Real Chromium "Registered" on production at 19:18 and 19:22 UTC (Let's Encrypt WSS, digest via the live XML directory)                                                                                                                                                                                                                                              |
| **Live — echo / media** (4 calls)                    | ~600 RTP packets each way per 12 s, 0 lost, jitter ≤ 18 ms; DTLS 1.2, SRTP `AES_CM_128_HMAC_SHA1_80`, opus; pair srflx/udp → host, RTT 23–94 ms; CDR `NORMAL_CLEARING`/200. After `0e1448a` the browser report carries levels (20:22: received 0.31 / 11.3 s, microphone 0.34 / 14.8 s, 0.1 % concealed)                                                            |
| **Live — TURN**                                      | relay-only gathering with API-minted credentials → 2 relay candidates (2.31.101.163) via `turn:3478` and `turns:5349`                                                                                                                                                                                                                                               |
| **Live — revoke**                                    | 6 device revocations → 6 `flush_registration` commands run by the agent → 0 registrations on the switch                                                                                                                                                                                                                                                             |
| **Live — carrier**                                   | `sw_main` REGED/UP over TLS, OPTIONS ping 1/1/1                                                                                                                                                                                                                                                                                                                     |
| **Live — PSTN calls**                                | 18:58 (approved A-10, to the Twilio 667 line): declined **SIP 603**, $0.00 (that Twilio account is inactive). **19:43:59 (owner)** to …3795 from +436…4041: 183 at 5 s, **answered by a person** at 18 s, 36 s connected, far-end hang-up, NORMAL_CLEARING/200; carrier codec **PCMU**; SignalWire QoS 100 % both legs, 0 lost, 0 flaws; billed 31.5 s, **$0.0051** |
| Live — DTMF, hold/resume                             | **not run**                                                                                                                                                                                                                                                                                                                                                         |
| Twilio / BulkVS preservation                         | fingerprints identical at the end (B)                                                                                                                                                                                                                                                                                                                               |

## E. Cost

| Item                     | Amount                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| One-time setup           | $0                                                                                                                                              |
| Hetzner server           | cx23 fsn1 **€5.49 net / €6.588 gross per month** (Hetzner API), 20 TB traffic included, €1.00 net/TB beyond; primary IPv4 €0.50/month (03 plan) |
| Fly                      | 1 always-on shared-cpu-1x 512 MB machine (iad) in the new Fly account, at Fly's list price (not looked up here)                                 |
| SignalWire number rental | $0 (the verified caller ID is used)                                                                                                             |
| SignalWire spend so far  | **$0.0051** (the owner's 19:44 call, voice-log charge; the 18:58 attempt was $0.00; echo calls never reach SignalWire)                          |
| Outbound minutes         | $0.0030 SIP + $0.0080 local = $0.0110/min (sum inferred; increment not documented)                                                              |
| Inbound / recording      | $0 (not enabled)                                                                                                                                |
| TURN bandwidth           | inside the server's 20 TB; ~39 MB/hour/direction per relayed call                                                                               |
| Twilio / BulkVS          | $0 added                                                                                                                                        |

## F. Remaining blockers

| Gate(s)                                                     | Needs                                                                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Prompt remote hang-up (confirmation)                        | the next call where the **other side** hangs up (SIP trace on until 22:07 UTC)                              |
| DTMF, hold/resume                                           | exercise on an answered call (an IVR for DTMF)                                                              |
| Provider cost reconciliation                                | **not implemented**: SignalWire's per-call cost ($0.0051 for 19:44) is not fetched into the call record yet |
| Twilio API rebuilt by CI on SignalWire pushes               | **Owner decision:** exclude SignalWire-only paths from `ci.yml`'s deploy filter (a Twilio pipeline change)  |
| Echo heard by a person                                      | **Owner action** (free): `/signalwire/diagnostics` → Run echo test, and listen                              |
| Registration renew                                          | keep a session open > 5 minutes (free)                                                                      |
| SignalWire trial status / balance                           | **SignalWire dashboard** check (not readable by API)                                                        |
| Recording, inbound + voicemail, E911, international, limits | **A-11** decisions (each separate)                                                                          |

## G. Final readiness statement

1. **Does `/signalwire` load?** **Yes.** On production, in real Chromium, with 0 console errors;
   the CSP admits the SignalWire API, WSS and TURN origins.
2. **Can the real browser register?** **Yes.** Production, 19:18 and 19:22 UTC, by digest against
   the live XML directory.
3. **Is the SIP connection trusted?** **Yes.** A Let's Encrypt certificate on
   `sip-signalwire.bestsoftphone.site:7443`, accepted by Chromium's default checks.
4. **Is two-way audio verified?** **Yes, end to end.** Browser ⇄ call server: echo tests, ~600
   packets each way per 12 s, 0 loss, audio levels measured both ways, DTLS-SRTP. Across the
   carrier (19:44 call): SignalWire's QoS shows 1,626 packets to and 1,758 from the callee, 0 lost,
   quality 100 % both legs, and the owner reports the callee picked up. No recording exists (none
   was made).
5. **Does the SignalWire gateway work?** **Yes.** REGED/UP over TLS, and it carried a real call into
   SignalWire, which placed the PSTN leg with the verified caller ID.
6. **Can one authorized PSTN call be completed?** **Yes.** The owner's call at 19:43:59 UTC to
   …3795 was answered by a person, stayed connected 36 s and ended normally (NORMAL_CLEARING), at
   **$0.0051**. (The first approved attempt, to the inactive Twilio 667 line, was declined 603.)
7. **Are inbound calls ready?** **No.** Deliberately not enabled (no number; A-11).
8. **Are Twilio and BulkVS completely unchanged?** **BulkVS: yes**, its fingerprint is identical.
   **Twilio: not completely.** No Twilio resource, configuration, env value or secret changed.
   But the repository's CI rebuilt and restarted the Twilio API twice on pushes that carried the
   SignalWire code (§B). The new build differs only additively, and the Twilio app does not load
   any of it. Separately, the Twilio account is inactive on Twilio's side.
