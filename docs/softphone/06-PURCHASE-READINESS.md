# Pre-purchase readiness review

> **Status update, 2026-12-07.** A server has since been provisioned and the platform is being
> deployed to it. It is **not** the size recommended below: it is a **CPX22** (2 vCPU / 3.7 GiB /
> 75 GiB), with **no volume attached** and **no Floating IP**, running **Ubuntu 26.04**.
>
> That is the _development_ profile from §12, and it is the right box for verification — which is
> what it is being used for. It is **not** the initial-production recommendation, and the sizing
> argument below still stands for production. What actually happened, including thirteen defects
> found only by deploying, is in [`09-DEPLOYMENT-LOG.md`](09-DEPLOYMENT-LOG.md).
>
> The §17 assumptions are being closed one at a time against the real host; the log records which.

Prices verified **2026-12-06** against hetzner.com and docs.hetzner.com. Sources:
`reference/hetzner-sizing.md`.

> This document is the gate. Read §17 and §18 before authorising any spend, and §19 before
> believing anything is production-ready.

---

## 1. Recommended server

**Hetzner Cloud `CPX32`, location `nbg1` (Nuremberg).**

| Property         | Value                                 |
| ---------------- | ------------------------------------- |
| vCPU             | 4 (shared, burstable)                 |
| RAM              | 8 GB                                  |
| Local SSD        | 160 GB                                |
| Traffic included | 20 TB/month                           |
| Price            | €35.99/month (monthly cap), excl. VAT |
| Hourly cap       | €0.0489                               |

**Why not a smaller plan.** `docs/softphone/reference/hetzner-sizing.md` computes the media
load precisely (≈160 kbit/s and ≈100 pps per G.711u call including headers; 10 concurrent
calls ≈1.6 Mbit/s and ≈1 000 pps) and then makes the point that matters: **on CX/CPX the vCPU
is a burstable share with neighbour steal, so call quality fails through jitter, timer
inaccuracy and disk-write latency long before it fails through CPU saturation.** `CPX32` is
chosen for latency headroom, not for core count.

**Why not `CCX23` yet.** Dedicated vCPU (4 cores, 16 GB, €86.49) is the correct fix _if_ the
benchmark in §14 shows jitter. Buying it first would be paying €50/month to avoid measuring.

**Why `nbg1` and not `fsn1`.** `fsn1` lists only `CPX02`/`CPX12`. `CPX22` and larger, and every
CCX type, are available only in `nbg1` among German locations. `hel1` is Helsinki, Finland.

---

## 2. Static IP requirements

| Requirement                                           | Resource          | Cost        |
| ----------------------------------------------------- | ----------------- | ----------- |
| The server's own IPv4                                 | **Primary IPv4**  | €0.50/month |
| A **stable egress address for the carrier allowlist** | **Floating IPv4** | €3.00/month |
| IPv6                                                  | Primary IPv6      | free        |

**Both are needed, and they are different things.** The Primary IP is what the server binds.
The Floating IP is the address BulkVS is told to trust.

Why the Floating IP is worth €3/month: a Primary IP can be reassigned but requires the server
to be **powered off** and is tied to one server. A Floating IP moves between servers **without
a power-off**. A rebuild therefore becomes: create the new server, move the Floating IP,
destroy the old one — with no support ticket to the carrier.

**IPv6 is disabled by default** (`enable_ipv6 = false`). FreeSWITCH's ICE agent advertises IPv6
host candidates when the host has a global IPv6 address; a carrier that cannot route IPv6 then
receives an SDP whose preferred candidate is unreachable. Enable it only after verifying
end-to-end IPv6 media.

---

## 3. Expected monthly cost

| Line                        | Net €/month |
| --------------------------- | ----------- |
| CPX32 (`nbg1`)              | 35.99       |
| Primary IPv4                | 0.50        |
| Floating IPv4               | 3.00        |
| Backups (20 % of instance)  | 7.20        |
| Volume, 200 GB @ €0.0572/GB | 11.44       |
| **Total, net**              | **58.13**   |

**VAT — the premise in the brief is wrong.**
[Verified](https://docs.hetzner.com/general/billing-and-account-management/billing-at-hetzner/value-added-tax/)

- Austrian business **with a VAT ID** → reverse charge, **0 %** → pay **€58.13**.
- Austrian customer **without a VAT ID** → **20 % Austrian VAT**, not 19 % German →
  **€69.76**.

(Invoices come from Hetzner Online GmbH, VAT DE 812871812. German 19 % applies only to German
customers.)

**Traffic overage: €0 expected.** 10 concurrent calls 24/7 would be ≈0.8 TB against a 20 TB
allowance. Overage is €1.00/TB if it ever matters. Recordings dominate storage instead:
µ-law WAV at ≈29 MB per call-hour per leg ⇒ ≈69 GB/month at 1 200 call-hours, which is why the
volume is 200 GB and the spool is a separate volume.

---

## 4. Exact firewall requirements

Full matrix with reasoning: `../../infra/hetzner/firewall/matrix.md`.

| #   | Source               | Proto | Port        | Purpose            | Public  | Carrier-only    |
| --- | -------------------- | ----- | ----------- | ------------------ | ------- | --------------- |
| 1   | admin VPN / fixed IP | TCP   | 22          | SSH                | no      | —               |
| 2   | any                  | TCP   | 7443        | SIP over WSS       | **yes** | —               |
| 3   | verified BulkVS      | UDP   | 5060        | carrier SIP        | no      | **yes**         |
| 4   | verified BulkVS      | TCP   | 5060        | carrier SIP/TCP    | no      | **yes**         |
| 5   | any                  | UDP   | 16384–16584 | RTP                | yes     | partly (see §8) |
| 6   | any                  | UDP   | 3478        | STUN/TURN          | yes     | —               |
| 7   | any                  | TCP   | 3478        | TURN/TCP           | yes     | —               |
| 8   | any                  | TCP   | 5349        | TURN/TLS           | yes     | —               |
| 9   | any                  | UDP   | 5349        | TURN/DTLS          | yes     | —               |
| 10  | any                  | TCP   | 443         | TURN/TLS on 443    | yes     | —               |
| 11  | any                  | UDP   | 49160–49200 | TURN relay         | yes     | —               |
| 12  | any                  | ICMP  | —           | path MTU discovery | yes     | —               |

**Not opened, deliberately:** 8021 (Event Socket), 5061 (no carrier TLS), 5066 (unsecured WS),
25/465, and any management port.

Three layers implement this: Hetzner Firewall (hypervisor, outside the guest), nftables (guest),
FreeSWITCH ACLs (application).

---

## 5. DNS records

Two records in the **existing Cloudflare zone**. Manual, documented, and deliberately not
Terraform-managed so a plan cannot disturb the live site's DNS.

| Type | Name                      | Content         | Proxy                     |
| ---- | ------------------------- | --------------- | ------------------------- |
| A    | `sip.bestsoftphone.site`  | the Floating IP | **DNS only (grey cloud)** |
| A    | `turn.bestsoftphone.site` | the Floating IP | **DNS only (grey cloud)** |

**Both must be unproxied.** Cloudflare's proxy does not pass WebSocket-upgrade on 7443 or
arbitrary UDP; proxying them would make the media path fail in a way that looks like a
certificate or firewall problem.

`_sip._tls` SRV is **not** published: browsers connect to an explicit WSS URL, and an SRV
record that nothing uses is one more thing to get wrong.

---

## 6. TLS requirements

| Requirement     | Detail                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Certificate     | CA-signed, for `sip.bestsoftphone.site` and `turn.bestsoftphone.site`                                                  |
| Where           | `/etc/freeswitch/tls/wss.key` + `wss.crt` (and `wss.pem`), `turn.crt` + `turn.key`                                     |
| Minimum version | TLS 1.2 (`tls-version=tlsv1.2,tlsv1.3`)                                                                                |
| Self-signed     | **never in production.** The repository contains no fallback; browsers refuse them for WSS regardless of configuration |
| Renewal         | ACME; a systemd timer that reloads FreeSWITCH and Coturn on change                                                     |
| Monitoring      | expiry is a diagnostics check — a certificate that lapses removes _all_ calling                                        |

---

## 7. BulkVS portal configuration

A human task. Every step has a verification attached.

| Step                                                                                | Where                                  | Verify                                  |
| ----------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------- |
| 1. Account enabled for termination                                                  | portal                                 | outbound CDR appears after a test call  |
| 2. Create an **IP trunk group** (not a registration trunk) with the **Floating IP** | Interconnection → Hosts → Trunk Groups | trunk shows the IP                      |
| 3. Record the trunk group name → `BULKVS_TRUNK_GROUP`                               | portal                                 | —                                       |
| 4. Add the DID(s) to the trunk group                                                | Inbound → DIDs                         | DID shows the trunk                     |
| 5. Take the **signalling source IP list from the portal**                           | —                                      | this is `carrier_cidrs`                 |
| 6. Lock the account to US/Canada                                                    | portal                                 | confirms there is no international path |
| 7. Confirm the caller-ID rule                                                       | portal                                 | the owned DID is accepted as `From`     |

**Do not create a SIP-registration trunk.** It must re-REGISTER every ≤25 s and delivers
inbound calls only to the most recently registered address, so one missed cycle silently
blackholes inbound.

---

## 8. Carrier IP allowlisting

| Question                                                 | Answer                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------- |
| What does BulkVS allowlist?                              | the trunk's **source IP** = the Floating IP                          |
| What source IPs must the firewall admit for 5060?        | BulkVS's signalling sources, taken from the **portal**               |
| Are those addresses consistent across BulkVS's own docs? | **No.** Three FAQ pages disagree (see `../02-PROVIDER-BULKVS.md` §3) |
| Are the carrier's RTP addresses published?               | **No.** Not anywhere.                                                |
| Consequence for RTP                                      | cannot be source-restricted today, so it is open on a narrow window  |

**Before opening 5060:** raise the discrepancy with BulkVS support and get the current list in
writing. `carrier_cidrs` defaults to empty precisely so this cannot be skipped by accident —
with it empty, 5060 is closed and FreeSWITCH's ACL denies everything.

---

## 9. SIP transport

| Fact              | Value                                           | Source   |
| ----------------- | ----------------------------------------------- | -------- |
| Carrier transport | **UDP 5060**, TCP 5060 available                | verified |
| TLS 5061          | not documented; `_sips._tcp` SRV does not exist | verified |
| Outbound target   | `sip.bulkvs.com`                                | verified |
| Browser transport | **WSS 7443 only**                               | design   |

The 1300-byte fragmentation threshold from the requirements document is not applied: browser
signalling is WSS (TCP-framed, no MTU limit) and the carrier leg carries a small PCMU-only SDP.

---

## 10. RTP port requirements

| Item                   | Value                                          |
| ---------------------- | ---------------------------------------------- |
| FreeSWITCH             | UDP 16384–16584 (201 ports)                    |
| Coturn relay           | UDP 49160–49200 (41 ports ≈ 20 relayed calls)  |
| Capacity at that width | ≈100 concurrent calls on the FreeSWITCH window |

A narrow, reviewable window rather than a `/16`. Widen in documented steps, updating all three
firewall layers in one change.

---

## 11. Coturn resource requirements

| Item                  | Initial                                                                                            | Notes                                              |
| --------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Placement             | same host as FreeSWITCH                                                                            | simplest, no extra IP                              |
| IP                    | shares the Floating IP                                                                             |                                                    |
| CPU                   | negligible at 10 calls                                                                             | memcpy plus DTLS for TURN-TLS                      |
| Bandwidth             | ≈64 kbit/s extra per relayed leg                                                                   | 40 % relay rate ⇒ ≈0.64 Mbit/s at 10 calls         |
| Ports                 | 3478 udp/tcp, 5349 tcp/udp, 443 tcp, 49160–49200 udp                                               |                                                    |
| **Port 443 conflict** | **none today**, because the web app is on Cloudflare Pages and nothing else on this host binds 443 | must be revisited if a reverse proxy is ever added |

**Growth step:** move Coturn to its own `CPX22` with its own IP (part of the €160.38 profile).
Do this when >15 concurrent calls, or at the first unexplained jitter.

---

## 12. CPU sizing

| Profile                | Build                                     | Calls (assumed) | Net €/month |
| ---------------------- | ----------------------------------------- | --------------- | ----------- |
| Development            | CPX22 + 50 GB volume                      | local only      | 27.35       |
| **Initial production** | **CPX32 + IPs + backups + 200 GB volume** | **≈10**         | **58.13**   |
| Growth                 | CCX23 + CPX22 (Coturn) + 500 GB volume    | ≈30–50          | 160.38      |

---

## 13–14. Expected capacity, and why there is no guarantee

**No simultaneous-call number is asserted as a guarantee.** What can be said:

- Per-call media load is measured and small: ≈160 kbit/s, ≈100 pps, ≈0.6 % of one core for a
  PCMU pass-through call.
- Transcoding is avoided by design (PCMU first), so the CPU cost is dominated by jitter
  buffers and recording I/O, not by DSP.
- The binding constraints are **scheduler latency**, **recording disk write latency** and
  **conntrack**, not core count.

**The number to quote is the one the benchmark produces**, in
`07-DEPLOYMENT-RUNBOOK.md` §7:

```
sipp -sn uac -d 300000 -m 20 -r 2 <carrier-less loopback target>
```

plus 10 real browser calls with a concurrent recording, watching
`fs_cli -x "show channels count"`, `sipp`'s RTP jitter report, and `iostat -x 1`.

**Until that runs, "≈10 concurrent calls on CPX32" is an assumption for planning, not a
capacity claim.**

---

## 15. Backup policy

| What              | How                                      | Frequency        | RTO              |
| ----------------- | ---------------------------------------- | ---------------- | ---------------- |
| Server image      | Hetzner backups (20 % of instance price) | daily, 7 slots   | ~30 min rebuild  |
| Recording spool   | **the upload path is the backup**        | continuous       | —                |
| FreeSWITCH config | Ansible + git                            | every deploy     | minutes          |
| Postgres          | Supabase's own backups (unchanged)       | provider-managed | provider-managed |
| R2 recordings     | Cloudflare durability                    | continuous       | —                |

**The spool is explicitly _not_ backed up, and that is a decision.** A recording is spooled,
uploaded, size-verified and only then unlinked. An unconfirmed file is never deleted — not by
the agent, not by the reaper. So the spool holds at most the un-uploaded tail, and a volume
snapshot would duplicate data R2 already has durably.

**What is unrecoverable:** a recording that was made and then lost in the window between
`link()` and the first upload attempt. That window is bounded by the 60 s sweep.

---

## 16. Monitoring and known single points of failure

### What to monitor

| Signal                   | Where                        | Alert                              |
| ------------------------ | ---------------------------- | ---------------------------------- |
| `callingOperational`     | `/api/softphone/diagnostics` | any non-`ok` check gating calling  |
| bridge last-event age    | same                         | > 15 min while calls are happening |
| gateway state            | same                         | `DOWN`                             |
| TURN configured          | same                         | `not-configured`                   |
| certificate expiry       | same                         | < 21 days                          |
| command queue backlog    | same                         | > 20 pending                       |
| unconfirmed recordings   | same                         | monotonically rising               |
| disk on the spool volume | node_exporter                | > 80 %                             |
| `conntrack` usage        | node_exporter                | > 80 % of 65536                    |

**A green `/api/health` proves nothing about calling.** The diagnostics endpoint exists
precisely because that is a separate question.

### Single points of failure — stated, not hidden

| #   | SPOF                      | Blast radius                                                                                               | Fix cost                                             |
| --- | ------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1   | **One FreeSWITCH host**   | all softphone calls stop                                                                                   | second server + DNS/SIP failover; not in this phase  |
| 2   | **One Coturn**            | relayed calls have no media; direct calls survive                                                          | the €160 growth profile                              |
| 3   | **The Hetzner egress IP** | carrier rejects the trunk                                                                                  | Floating IP move                                     |
| 4   | **The Fly-hosted API**    | new credentials cannot be minted; **existing calls survive**, because the media path never touches the API | already multi-machine; document the failure mode     |
| 5   | BulkVS itself             | no PSTN access                                                                                             | second carrier — an adapter slot exists (SignalWire) |
| 6   | Certificate expiry        | **all** browser calling stops                                                                              | ACME + expiry monitoring                             |

#4 is worth emphasising: an API outage does **not** drop calls in progress. That is a property
of the design (media never traverses the API), and it is the reason the FreeSWITCH side is
independent rather than an API extension.

---

## 17. Remaining untested assumptions

Every one of these is a place where this implementation is reasoning rather than evidence.

| #   | Assumption                                                                         | Consequence if wrong                                                            | Verified by                               |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------- |
| A1  | FreeSWITCH 1.11.4 builds from source on Debian bookworm with the module list given | the image does not build                                                        | Runbook §2                                |
| A2  | `wss-binding` on 7443 with a CA-signed cert registers a browser                    | no calling at all                                                               | Runbook §6                                |
| A3  | DTLS-SRTP negotiates without `rtp-secure-media`                                    | no audio                                                                        | Runbook §7                                |
| A4  | `apply-candidate-acl` with `rfc1918.auto,wan.auto` admits browser candidates       | one-way audio                                                                   | Runbook §7                                |
| A5  | PCMU-first avoids transcoding against the carrier                                  | CPU cost and latency                                                            | `fs_cli -x "show channels"` codec columns |
| A6  | BulkVS accepts an INVITE from this IP with this caller ID                          | no outbound calls                                                               | Runbook §8                                |
| A7  | BulkVS's portal IP list is complete and stable                                     | 5060 closed, or open to the wrong hosts                                         | BulkVS support, in writing                |
| A8  | The billing increment is 6 s                                                       | reconciliation delta is systematically wrong                                    | measured from carrier CDRs                |
| A9  | Attestation is applied automatically to owned DIDs                                 | calls may be flagged as spam                                                    | measure, then decide                      |
| A10 | Coturn's `external-ip` on a shared Floating IP relays correctly                    | relayed calls have no audio                                                     | Runbook §7                                |
| A11 | ≈10 concurrent calls on CPX32 without jitter                                       | quality complaints                                                              | Runbook §7 benchmark                      |
| A12 | The recording spool survives a container restart                                   | lost audio                                                                      | Runbook §9 (restart mid-call)             |
| A13 | `mod_xml_curl` directory lookups work with HTTP basic against the API              | no registration at all                                                          | Runbook §6                                |
| A14 | Concurrency and daily limits are enforced correctly against Postgres               | unbounded spend                                                                 | CI with a real database                   |
| A15 | The dialplan's NANPA regex and the shared policy agree in practice                 | a destination the policy allows is refused by FreeSWITCH, or worse, the reverse | Runbook §8, negative tests                |

A15 is the most dangerous of the fifteen: two independent implementations of the same rule can
drift. They are deliberately duplicated (that is the point of defence in depth), which means a
test that only exercises one of them proves nothing about the other.

---

## 18. Manual production verification procedure

Run in order. **Do not place a real PSTN call until step 6 passes.**

1. `terraform plan` → review → obtain written authorisation → `apply`.
2. `ansible-playbook playbook.yml --check --diff` → then without `--check`.
3. DNS: both A records, both **unproxied**. `dig +short sip.bestsoftphone.site`.
4. Certificates issued and installed. `openssl s_client -connect sip.bestsoftphone.site:7443`.
5. **Egress IP confirmed on the host**: `curl -s https://ifconfig.me`. It must equal the
   Floating IP before BulkVS is configured. _This is the step people skip._
6. Local SIP registration only: a test extension, no carrier. Then a browser on
   `/softphone/dial` reaching `Registered`.
7. Two local loopback calls: two-way audio, hold/resume, DTMF.
8. BulkVS trunk configured with the verified egress IP. `fs_cli -x "sofia status gateway
bulkvs"` reports `UP`.
9. **One outbound call to a number you control.** Confirm audio both ways, correct caller ID,
   and one CDR row in the portal with a plausible `durationSecs`.
10. **One inbound call** to the DID. Confirm the browser rings, answering connects audio, and
    the call ledger records the answering device.
11. DTMF into a real IVR (a bank's or a toll-free menu). Confirm the digits register.
12. Recording enabled for one number; place a 30 s call; confirm the row becomes `storedAt` and
    plays back.
13. Benchmark per §14 and record the number.
14. Enable one user at a time. Watch `/api/softphone/diagnostics` after each.

**Never run a live 911 call as a connectivity test.** Emergency calling is refused by design;
do not attempt to prove otherwise.

---

## 19. What this enables, and what it does not

**Ready:** the code, the schema, the infrastructure definitions, the runbook, the rollback, and
the Twilio-isolation evidence.

**Not ready, and not claimed:** a production telephony service. No call has been placed. No
media path has been exercised. No database has run the migration. No SIP trunk has passed an
INVITE. §17 lists fifteen assumptions; until steps in §18 have been run, treat this as a
verified implementation waiting for a server — which is exactly what it is.

**The purchase decision is yours, and §3 is the number.**
