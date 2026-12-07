# Production Readiness Gates

Thirteen gates. Each one is either **VERIFIED with evidence** or **NOT VERIFIED**. No gate is
marked verified because a process runs, a port is open, a file exists, or a test was mocked —
those are the four ways this deployment has already been misled once each.

Legend: ✅ verified · ◐ partially verified (evidence for part of the claim) · ❌ not verified

| #   | Gate               | Status |
| --- | ------------------ | ------ |
| 1   | FreeSWITCH         | ✅     |
| 2   | XML directory      | ◐      |
| 3   | Trusted WSS        | ❌     |
| 4   | SIP registration   | ❌     |
| 5   | Dialplan execution | ❌     |
| 6   | WebRTC signaling   | ❌     |
| 7   | Two-way RTP        | ❌     |
| 8   | TURN               | ◐      |
| 9   | BulkVS inbound     | ❌     |
| 10  | BulkVS outbound    | ❌     |
| 11  | CDR reconciliation | ❌     |
| 12  | Recording upload   | ❌     |
| 13  | Twilio regression  | ✅     |

---

## 1. FreeSWITCH — ✅ VERIFIED

| Claim                     | Evidence                                                 |
| ------------------------- | -------------------------------------------------------- |
| Container healthy         | `docker inspect` → `healthy`, `restarts=0`               |
| Modules                   | **17 of 17** loaded (`show modules`)                     |
| SIP profiles              | `internal` and `external` both `RUNNING`                 |
| WSS listening             | `LISTEN 2.31.210.157:7443`                               |
| Public address advertised | `ext-sip-ip [2.31.210.157]`                              |
| Carrier gateway           | `external::bulkvs` → `UP`, `NOREG` (correct for IP auth) |

Reproduce: `infra/verify/diag.sh`, then `docker exec … fs_cli -x "sofia status"`.

## 2. XML directory — ◐ PARTIALLY VERIFIED

**Verified:**

- The route defect is fixed. FreeSWITCH requested `/api/softphone/bridge/directory`, which no
  controller served → **404**. The binding now requests `/api/softphone/directory`, which is what
  `SoftphoneDirectoryController` is mounted at (global prefix `api`).
- FreeSWITCH now reaches the endpoint and receives **HTTP 200** (was 404).
- The endpoint contract is verified against `infra/verify/xml-curl-stub.py`:
  - valid credential → `<param name="a1-hash" …>` returned, `<user id="sp_…">` present;
  - unknown user → empty `<section/>` (refused, not admitted);
  - foreign domain → empty `<section/>`;
  - wrong Basic password → **401**; missing header → **401**.
- 20 new automated tests cover success, unknown user, malformed username, foreign domain,
  dial-string refusal, database failure, XML-injection attempts, and the guard. Full API suite:
  **615 tests passing**, `tsc --noEmit` clean.

**NOT verified — the remaining blocker:**

FreeSWITCH does **not** consult `mod_xml_curl` when a REGISTER arrives. With the stub running and
the binding provably correct, a REGISTER produced **zero** directory requests (`served: 0,
refused: 0`). FreeSWITCH challenges with the correct realm — `WWW-Authenticate: Digest
realm="softphone.internal"` — and then has no way to obtain the credential.

Two candidate causes were fixed and neither resolved it:

- the binding URL (above);
- the missing `<section name="directory">` in `freeswitch.xml`, which was absent because the config
  was rebased on FreeSWITCH's `conf/minimal` (that tree defines no users, so it has no directory
  section). Without the section FreeSWITCH does not treat the directory as XML-configurable, so
  `mod_xml_curl` could not be consulted at all. The section is now present and the file parses.

**Next diagnostic, in order:**

1. `fs_cli -x "reloadxml"` then `fs_cli -x "xml_locate directory"` — does FreeSWITCH report a
   directory section at all, and does the request go out?
2. Raise `mod_xml_curl`'s own logging (`console loglevel debug` plus
   `<param name="debug" value="true"/>` on the binding) and watch for the HTTP request.
3. Confirm `mod_xml_curl` registered its `directory` binding: `fs_cli -x "show api"` includes
   `xml_curl`, and `fs_cli -x "module_exists mod_xml_curl"` → `true`.
4. Check whether the profile's `directory` lookup happens before or after the 401 challenge, and
   whether `auth-calls=true` with a `force-register-domain` mismatch short-circuits it.

A handshake-level packet capture on loopback (`tcpdump -i lo port 3999`) would settle whether the
request ever leaves FreeSWITCH.

## 3. Trusted WSS — ❌ NOT VERIFIED

The listener on 7443 is up, but the certificate is **self-signed**, CN `softphone-staging.local`,
90-day, with the server IP in the SANs. **No browser will accept it without a warning**, so WSS is
not production-ready and is explicitly not claimed to be.

Not done, and each requires things this session deliberately did not buy or create (a domain and a
DNS record):

| Requirement                       | State                                                     |
| --------------------------------- | --------------------------------------------------------- |
| Real FQDN                         | none — no DNS record exists                               |
| CA-issued certificate             | none                                                      |
| Correct chain                     | n/a                                                       |
| Automated renewal                 | none (no ACME client configured)                          |
| FreeSWITCH WSS certificate config | done (`tls-cert-dir`, `tls-version`, `wss-binding :7443`) |
| Renewal / reload procedure        | not written                                               |
| Expiry monitoring                 | not implemented                                           |
| Browser acceptance test           | **not performed — no browser has connected**              |

Note the certificate permissions defect already found and fixed: the key was `root:root 0640` and
unreadable by the container's `freeswitch` user. Any production certificate must be readable by
uid 10001 or WSS silently fails to bind.

## 4. SIP registration — ❌ NOT VERIFIED

**Verified:** a REGISTER reaches FreeSWITCH and is challenged correctly —
`SIP/2.0 401 Unauthorized`, `WWW-Authenticate: Digest realm="softphone.internal",
algorithm=MD5, qop="auth"`. The realm is right, which means the profile and the directory realm
agree.

**NOT verified:** no authenticated registration has ever succeeded; `show registrations` is
`0 total`. Consequences: none of the required lifecycle cases (valid, invalid, expired, revoked,
duplicate, renewal, disconnect, reconnect, refresh, multiple devices, removal) have been
exercised against a browser. Valid/invalid/expired/revoked are covered **only** as unit tests of
`findDirectoryUser`'s SQL predicate — that is not the same claim.

Root cause is gate 2: no credential can be obtained, so the second REGISTER cannot be
authenticated.

## 5. Dialplan execution — ❌ NOT VERIFIED

The contexts and extensions load: `softphone-internal` with `emergency_refusal`,
`premium_rate_refusal`, `softphone_outbound` (NANPA) and `softphone_outbound_refusal`;
`softphone-carrier` with inbound DID routing and a refusal. `mod_dialplan_xml` is loaded.

**No extension has executed.** An INVITE is challenged with 407 and cannot be answered without a
directory credential, so the dialplan is never reached. The following are therefore **untested
claims**, not verified behaviour:

- emergency destinations are refused;
- only NANPA destinations are permitted;
- international destinations are refused;
- the carrier route is `sofia/gateway/bulkvs`;
- rejection causes are recorded.

Harness in place and ready: `infra/verify/sipp/invite-auth.xml` (auth-aware, addresses
`softphone.internal` so the realm matches) and `infra/verify/sip-and-dialplan-test.sh`, which runs
911 / 9005551234 / +43112 / 4312345678 and prints the matched extension and hangup cause.

## 6. WebRTC signaling — ❌ NOT VERIFIED

No browser has ever connected. Nothing to report.

## 7. Two-way RTP — ❌ NOT VERIFIED

**No RTP packet has traversed the media path.** Ports 16384–16584/udp are open and the RTP window
matches `switch.conf.xml`, coturn and the firewall matrix. That is configuration, not media.

## 8. TURN — ◐ PARTIALLY VERIFIED

| Claim                                 | Status                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| STUN answers on the public address    | ✅ `turnutils_stunclient` → `Response origin: 2.31.210.157:3478`                             |
| Private peers denied (anti-SSRF)      | ✅ a loopback peer returns **403 Forbidden IP**                                              |
| REST credential format accepted       | ✅ an allocation is granted with the API's format                                            |
| A **wrong** credential is rejected    | ◐ not cleanly demonstrated — `turnutils_uclient`'s exit timing is not a reliable auth oracle |
| TURN relay actually used by a browser | ❌ not tested                                                                                |

## 9. BulkVS inbound — ❌ NOT VERIFIED

No DID exists, no trunk is built, and no carrier IP is authorised. `trusted-carriers` is deny-all
by design, so even the signalling address would be refused. Inbound calling cannot work.

## 10. BulkVS outbound — ❌ NOT VERIFIED

The gateway is `UP` and `NOREG`, which means _configured_, nothing more. No call has been placed
and none may be without authorisation. Outstanding: portal configuration, source-IP authorisation
of `2.31.210.157`, confirmed signalling and media IPs, caller-ID authorisation, destination
permissions, billing increments.

## 11. CDR reconciliation — ❌ NOT VERIFIED

No call has produced a CDR. The API ingest path (`POST /api/softphone/bridge/events`), the bridge
HMAC, and the `sonphoneCall` state machine are covered by unit tests only.

## 12. Recording upload — ❌ NOT VERIFIED

No recording exists. The upload path (R2 SigV4) has never been exercised against a real object
store, and no R2 credentials have been supplied.

## 13. Twilio regression — ✅ VERIFIED

| Claim                 | Evidence                                                                        |
| --------------------- | ------------------------------------------------------------------------------- |
| `/voice/*` untouched  | full API suite **615 passing**, including the 16 Twilio-preservation assertions |
| Type safety           | `tsc --noEmit` exit 0                                                           |
| No shared file broken | the only shared files modified are additive exports                             |

The Twilio implementation has not been modified in this work.

---

## What would move each gate

| Gate | The single thing that proves it                                                    |
| ---- | ---------------------------------------------------------------------------------- |
| 2    | `xml_locate directory` shows a directory request reaching the endpoint on REGISTER |
| 3    | a browser loads the portal over WSS with no certificate warning                    |
| 4    | `show registrations` lists the device, then a second REGISTER renews it            |
| 5    | the matched extension name appears in FreeSWITCH's log for each destination class  |
| 6    | a browser completes SDP offer/answer                                               |
| 7    | RTP counters advance in both directions and audio is audible                       |
| 8    | a browser with TURN forced uses the relay allocation                               |
| 9    | an inbound call to the DID rings the registered device                             |
| 10   | an outbound call reaches a NANPA destination through `bulkvs`                      |
| 11   | a CDR row matches the call                                                         |
| 12   | an object exists in R2 matching the recording metadata                             |

## Honest summary

The media server is healthy and its SIP layer is genuinely up. The directory endpoint is correct
and tested. **But no device has registered, no dialplan extension has executed, and no audio has
flowed.** Gates 3–7 and 9–12 are open, and gate 2 has one unresolved cause behind it.

The platform is _not_ a functioning softphone today. Calling it one would repeat the mistake this
work exists to correct.
