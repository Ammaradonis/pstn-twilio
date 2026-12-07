# BulkVS — what it actually is

Every claim here is tagged with its provenance. Sources and raw notes:
`reference/bulkvs-reference.md`.

---

## 1. The question the brief asked, answered first

> "Determine whether the actual required authentication is source-IP-based, account API
> credentials, SIP registration credentials, or some combination."

**All three exist, and they are three different things.** [V]

| Mechanism                                               | What it authenticates                                                                                                           | Where it lives                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **Source-IP allowlist**                                 | the _trunk_ (an "IP trunk group" created with `PUT /trunkGroups`)                                                               | BulkVS portal → Interconnection |
| **SIP registration**                                    | the _trunk_, alternatively (a trunk group created with `POST /trunkGroups`, where the trunk group name **is** the SIP username) | same                            |
| **HTTP basic** on `https://portal.bulkvs.com/api/v1.0/` | the _account API_ (CDRs, DIDs, E911)                                                                                            | API credentials                 |

This deployment uses **source-IP for the trunk** and **HTTP basic for the account API**.
The reasoning is in `../01-ARCHITECTURE.md` AD-3: a registration trunk must re-REGISTER
every ≤25 s [V] and delivers inbound calls only to the most recently registered address, so
a single missed re-REGISTER silently blackholes inbound. An IP trunk has no such timer.

---

## 2. `BULKVS_PRIMARY_TOKEN` — not a BulkVS term

The brief asked for this to be resolved explicitly. Result:

- The string appears on **no BulkVS page** and in **no version of the published OpenAPI
  specification** [V].
- It is referenced by **no code** in this repository. Verified by grepping every `.ts`,
  `.tsx`, `.js`, `.json`, `.yml`, `.yaml`, `.toml` and `.example` file.
- The nearest real concepts are (a) **"Primary Account Username"** in `/accountDetail`,
  paired with an account API key for HTTP basic, and (b) the `Password` field of a
  _SIP-registration_ trunk group. Those are different objects on different screens.

**Therefore this implementation does not read it.** The variables it reads are
`BULKVS_API_USERNAME` and `BULKVS_API_KEY`, named after the concepts that actually exist.
`SoftphoneConfig.describeConfig()` reports `BULKVS_PRIMARY_TOKEN` as `not read by the API`
with the note above, so the diagnostics page says so out loud rather than leaving an
operator to wonder.

**Action needed from the operator:** state which value `BULKVS_PRIMARY_TOKEN` holds. If it
is the account API key, rename it to `BULKVS_API_KEY`. If it is a SIP password, it belongs
to a registration trunk, which this design does not use, and it should be deleted.

---

## 3. Signalling addresses — BulkVS contradicts itself

Three BulkVS FAQ pages give three different lists [V]:

| Page               | Addresses listed                                                    |
| ------------------ | ------------------------------------------------------------------- |
| outbound FAQ       | `199.255.157.198`, `162.249.171.198`, `69.12.88.198`, `76.8.29.198` |
| inbound FAQ        | `162.249.171.198`, `23.190.16.198`, `76.8.29.198`                   |
| "IP addresses" FAQ | same three as inbound, and says to use them for outbound too        |

Live DNS on the verification date: SRV `_sip._udp` / `_sip._tcp` resolved to
`nyc-198 = 162.249.171.198`, `dal-198 = 76.8.29.198`, `la-198 = 23.190.16.198`, all on 5060.
`199.255.157.198` has PTR `ncs.bulkvs.com`. `_sips._tcp` does **not** exist.
`stir.bulkvs.com` = `199.255.157.197`.

**Carrier media (RTP) addresses are not published at all** [V].

Newer BulkVS guidance (its LiveKit pages) deliberately stops publishing IPs and tells
customers to read them in the portal.

**Consequences, all of which are implemented:**

1. `carrier_cidrs` in Terraform and the Ansible inventory **defaults to empty**, which
   closes 5060 and makes the FreeSWITCH carrier ACL deny everything. That is the correct
   pre-verification state, not an oversight.
2. The firewall matrix and the runbook both say: take the list from the **portal**, and
   raise any discrepancy with BulkVS before opening 5060.
3. RTP cannot be source-restricted today, so it is open on a narrow, documented port window
   (`16384-16584`) rather than a `/16`.

---

## 4. Caller ID

BulkVS accepts exactly three `From` formats [V]:

```
3109060901        (10 digits)
13109060901       (11 digits)
+13109060901      (E.164)
```

Anything else is rejected, and **the number must be on the account**.

Two corrections to the requirements document:

1. **"11 digits is mandatory" is false.** Ten digits and E.164 are equally acceptable.
2. **The `P-Asserted-Identity` example is unsupported.** The document proposed
   `PAI: <sip:+1NPANXXXXXX@https://bulkvs.com>`. That string appears in **no** BulkVS source,
   and `https://bulkvs.com` is not a valid SIP URI host form for this purpose. BulkVS does not
   document PAI at all.

What this implementation does instead, in `../01-ARCHITECTURE.md` AD-3 and
`infra/freeswitch/conf/dialplan/softphone_outbound.xml`:

- the caller ID is **always** the owning DID's own E.164 — never client-supplied;
- it is set as `effective_caller_id_number` (E.164, which BulkVS accepts) and the gateway is
  configured with `caller-id-in-from=true` so the carrier sees it in `From`;
- `P-Asserted-Identity` is _also_ set as `<sip:+1…@sip.bulkvs.com>`, which is syntactically
  correct, **as a belt only** — with a comment saying BulkVS does not require it.

---

## 5. STIR/SHAKEN

BulkVS runs a hosted **STI-AS and STI-VS** [V]:

```
POST https://stir.bulkvs.com/stir/v1/signing?id=<account>&key=<key>
POST https://stir.bulkvs.com/stir/v1/verification?id=<account>
```

Request and response are JSON; the response carries an `Identity` header value. Attestation
levels A/B/C are defined.

**What is NOT documented [V]:**

- which attestation level is applied to a call that BulkVS signs automatically;
- what happens to an unsigned call;
- whether a customer can request a specific attestation level.

BulkVS's marketing says termination includes "all calls having STIR/SHAKEN enabled", which
implies automatic signing for owned DIDs but does not state the level.

**Therefore this implementation does not sign anything itself** and does not claim any
attestation level:

- `SoftphoneNumber.stirShakenEnabled` defaults `false`;
- the provider status page reports `stirShaken: 'not-configured'`;
- the portal never claims "verified caller ID" or "A-level attestation";
- a signing client is a documented future step that requires the account credentials and a
  measured answer to the questions above.

**"STIR/SHAKEN attestation" is not the same as "registered with the Free Caller Registry."**
The former is a cryptographic signature on the call; the latter is a reputation database
entry. Registering does not produce an `Identity` header, and the requirements document's
suggestion to treat them as equivalent would be a false claim to the recipient's carrier.

---

## 6. E911

| Fact                                   | Value                                                                 |
| -------------------------------------- | --------------------------------------------------------------------- |
| Provisioning                           | `POST /validateAddress` → AddressID → `POST /e911Record`              |
| Caller name limit                      | 20 characters                                                         |
| Cost                                   | $0.49 per number per month                                            |
| Database-verification test destination | **`922`**                                                             |
| Alternative test destination           | `933` (appears in newer guides only)                                  |
| Real emergency destination             | `911`                                                                 |
| Dispatchable location                  | a static address per DID, or Dynamic E911 via an `X-ng911` SIP header |

**This platform does not offer emergency calling**, and refuses it in three layers
(`../01-ARCHITECTURE.md` AD-4). Registering a US address for a user physically in Austria
would be a false statement to a dispatch system, and there is no compliant route to Austrian
emergency services through BulkVS, which does not terminate to Austria.

**No 922 test-call button exists.** A "test 911" feature is how a real emergency call gets
placed by accident. The carrier's own verification is a manual step in the runbook.

---

## 7. Coverage, rates and billing

| Fact                    | Value                                     | Provenance                   |
| ----------------------- | ----------------------------------------- | ---------------------------- |
| Origination             | US + Canada                               | [V]                          |
| Termination             | "North American dialing plan (1+)" = NANP | [V]                          |
| International rate card | none published                            | [V]                          |
| Premium-rate policy     | none published                            | [V]                          |
| Outbound US             | ~$0.004/min                               | [V] (2026-12-06)             |
| Inbound                 | ~$0.0003/min + ~$0.06 MRC                 | [V]                          |
| Toll-free inbound       | ~$0.0055/min + ~$0.14 MRC                 | [V]                          |
| DID MRC                 | ~$0.05–0.06/month                         | [V] (OpenAPI example values) |
| **Billing increment**   | **not documented anywhere**               | [V]                          |
| **Minimum duration**    | **not documented anywhere**               | [V]                          |

**The requirement's "6-second billing increment" is unverified.** It appears in no BulkVS
source. This implementation therefore:

- computes `billableSeconds` from a **configurable** increment
  (`DEFAULT_BILLING_INCREMENT_SECONDS = 6`) and labels it explicitly as _our own estimate_;
- reconciles that estimate against the carrier's actual CDRs
  (`SoftphoneCdrReconciliation`), where `durationSecs` and `amount` are authoritative;
- never presents the estimate as the carrier's charge.

That is the honest treatment of an undocumented number, and it is testable:
`billableSecondsFor()` takes the increment as a parameter.

---

## 8. Codecs and DTMF

| Codec         | Documented?                         |
| ------------- | ----------------------------------- |
| G.711u (PCMU) | **yes**                             |
| G.729a        | **yes**                             |
| G.711a (PCMA) | **no**                              |
| Opus          | **no**                              |
| T.38          | yes, pass-through "where available" |

| DTMF                           | Documented? |
| ------------------------------ | ----------- |
| RFC 2833 / RTP telephone-event | **yes**     |
| In-band (G.711u)               | **yes**     |
| SIP INFO                       | **no**      |

Consequences implemented:

- `SOFTPHONE_CODEC_PREFERENCES` defaults to `PCMU,OPUS`. PCMU first means a browser
  negotiates PCMU end-to-end and FreeSWITCH **never transcodes**, which is both cheaper and
  lower-latency than the documented alternative of forcing Opus and transcoding every call.
- The external SIP profile offers **PCMU only** to the carrier, because offering something
  BulkVS does not document as supported invites a 488.
- `dtmf-type=rfc2833` on both profiles. `start_dtmf` (in-band generation) is **not** enabled
  globally; it exists as a documented per-call remedy for a gateway that strips
  telephone-event, and enabling it always would double the DTMF on any endpoint that
  already relays RFC 2833.

---

## 9. Transport

| Fact               | Value                                                     |
| ------------------ | --------------------------------------------------------- |
| Ports              | **5060 only**                                             |
| Transports         | **UDP and TCP**                                           |
| TLS / 5061         | **not documented**, and no `_sips._tcp` SRV record exists |
| Outbound target    | `sip.bulkvs.com`, SRV `_sip._udp` / `_sip._tcp`           |
| Outbound RURI form | `1NXXNXXXXXX@sip.bulkvs.com`                              |

So the carrier-facing gateway is UDP:5060 by default, switchable to TCP
(`BULKVS_SIP_TRANSPORT`). It is **not** configured for TLS, because a TLS gateway against a
carrier that does not document it would fail to register and look like a credential problem.

The 1300-byte fragmentation threshold in the requirements document is **not** applied
blindly. It is moot on this path: browser signalling is WSS (TCP-like framing, no MTU
limit), and the carrier leg carries a small SDP with PCMU only. An MTU concern would only
arise with a large candidate list over UDP to the carrier, which this design does not
produce.

---

## 10. Concurrency limits

Per-IP `MaxOut` and per-trunk `MaxIn`/`MaxOut` exist, each bounded by an account limit [V].
The account ceiling is **not published**, and there is **no documented CPS limit** [V].

No figure is asserted in this repository. `/api/softphone/diagnostics` reports what is
observable (registered devices, active calls), and the readiness report states plainly that
the concurrency number is an assumption to be measured.

---

## 11. API rate limits

**No rate limits are documented** [V]. There is no 429 in the OpenAPI specification [V]. The
only caps found are `e911Record` (≤ 10 000) and a 90-day window for `portTn`.

The reconciliation client is therefore written defensively: it is a scheduled job with a
bounded page size, not a hot loop.
