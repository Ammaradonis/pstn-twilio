# Hetzner Cloud sizing & cost spec — FreeSWITCH + Coturn (WebRTC), Germany

**Pricing verified: 2026-12-06** (Europe/Vienna). Sources: hetzner.com server-plan pages, docs.hetzner.com, docs.hetzner.cloud, registry.terraform.io, galaxy.ansible.com. All prices **excl. VAT**, EUR, hourly + monthly price cap.

## Key corrections to the brief

1. `CX22/32/42/52/62` no longer exist. Cost-Optimized is now **CX23/CX33/CX43/CX53** + Arm **CAX11/21/31/41** — and that plan is badged **"Currently not available"** on the overview page at verification time.
2. The current EU shared line is **CPX02/12/22/32/42/52/62** (new gen). `CPX11/21/31/41/51` still exist but are now listed **only in US locations**.
3. **CCX13–CCX63** naming is unchanged. All dedicated plans are priced higher in **nbg1** than in **hel1**.
4. Primary IPv4 **is** charged separately (€0.50/mo) — the premise is correct. Primary IPv6 is free.
5. Austrian B2B with a valid VAT ID = **reverse charge (0%)**; Austrian customer **without** a VAT ID pays **20% Austrian VAT, not 19% German VAT**.

## 1. Shared-vCPU: CPX (Regular Performance) — [VERIFIED](https://www.hetzner.com/cloud/regular-performance/)

| Type  | vCPU | RAM   | SSD    | Traffic | €/h    | €/mo (nbg1) |
| ----- | ---- | ----- | ------ | ------- | ------ | ----------- |
| CPX02 | 1    | 1 GB  | 20 GB  | 20 TB   | 0.0088 | 6.49        |
| CPX12 | 1    | 2 GB  | 40 GB  | 20 TB   | 0.0160 | 11.99       |
| CPX22 | 2    | 4 GB  | 80 GB  | 20 TB   | 0.0272 | 19.99       |
| CPX32 | 4    | 8 GB  | 160 GB | 20 TB   | 0.0489 | 35.99       |
| CPX42 | 8    | 16 GB | 320 GB | 20 TB   | 0.0953 | 69.99       |
| CPX52 | 12   | 24 GB | 480 GB | 20 TB   | 0.1370 | 100.99      |
| CPX62 | 16   | 32 GB | 640 GB | 20 TB   | 0.1779 | 130.49      |

Legacy CPX11/21/31/41/51 (2–16 vCPU, 2–32 GB, 40–360 GB): **US only** (HIL/ASH), €17.99 / 32.49 / 62.99 / 120.99 / 238.49.

**Cost-Optimized CX/CAX** ([VERIFIED](https://www.hetzner.com/cloud/cost-optimized/), nbg1 & hel1, same price): CX23 €5.99 (2/4/40), CX33 €8.99 (4/8/80), CX43 €16.49 (8/16/160), CX53 €29.99 (16/32/320); CAX11 €6.49 (2/4/40), CAX21 €10.99 (4/8/80), CAX31 €21.49 (8/16/160), CAX41 €41.49 (16/32/320). All 20 TB. **Plan flagged "Currently not available".**

## 2. Dedicated-vCPU: CCX — [VERIFIED](https://www.hetzner.com/cloud/general-purpose/)

| Type  | vCPU | RAM    | SSD    | Traffic | €/h    | €/mo nbg1 | €/mo hel1 |
| ----- | ---- | ------ | ------ | ------- | ------ | --------- | --------- |
| CCX13 | 2    | 8 GB   | 80 GB  | 20 TB   | 0.0593 | 43.49     | 36.99     |
| CCX23 | 4    | 16 GB  | 160 GB | 20 TB   | 0.1178 | 86.49     | 73.49     |
| CCX33 | 8    | 32 GB  | 240 GB | 30 TB   | 0.1891 | 138.99    | 117.99    |
| CCX43 | 16   | 64 GB  | 360 GB | 40 TB   | 0.3766 | 276.49    | 234.99    |
| CCX53 | 32   | 128 GB | 600 GB | 50 TB   | 0.7267 | 533.99    | 453.49    |
| CCX63 | 48   | 192 GB | 960 GB | 60 TB   | 1.1626 | 853.99    | 725.49    |

## 3. Locations

[VERIFIED] German locations offered: **nbg1** (Nuremberg) and **fsn1** (Falkenstein). **hel1 is Helsinki, Finland** — not Germany.
[VERIFIED] **Not all types are available in every German location.** As listed 2026-12-06: `fsn1` appears only for **CPX02 and CPX12**; CPX22–CPX62, all CCX, and CX/CAX list **nbg1** (plus hel1). So the practical dedicated-vCPU German site is **nbg1**.
[UNVERIFIED/ASSUMPTION] Per-location network capacity: Hetzner publishes no per-location bandwidth figure on these pages.

## 4. IPv4 / IPv6 pricing — [VERIFIED](https://docs.hetzner.com/cloud/servers/primary-ips/overview/)

- Primary IPv4: **€0.50/mo** (€0.0008/h). Primary IPv6: **free**.
- Server prices **exclude** public IPs ([docs](https://docs.hetzner.com/cloud/servers/overview)).
- Max **1 Primary IPv4 + 1 Primary IPv6 per server**.
- **Reassignment:** Primary IPs are independent resources — creatable without a server and assignable at server creation. For an existing server, add/remove/replace requires power state **"off"**. For carrier allowlisting a **Floating IP is the better primitive** (see 7).

## 5. Traffic — [VERIFIED](https://www.hetzner.com/cloud/regular-performance/)

- EU-Central: **≥20 TB included**; overage **€1.00 per additional TB** (CCX33+ get 30–60 TB).
- Page label reads "€ 1.00 per **hour**" — a template bug (the component is per-TB; AP shows €7.40/TB). Budget as €1.00/TB.
- Traffic is **not unlimited** — it is a large included allowance.

## 6. Backups, snapshots, volumes

- **Backups = 20% of the instance price** [VERIFIED by arithmetic + page]: page states "Backups mo. price related to instance, starting at €1.0980" and €1.0980 = exactly 20% × €5.49 (CPX02). 7 daily slots per server ([docs](https://docs.hetzner.com/cloud/servers/backups-snapshots/overview)).
- **Snapshots: €0.0143 per GB per month** [VERIFIED], manual, kept until deleted.
- **Volumes: €0.0572 per GB per month** [VERIFIED from the price component on [block storage](https://www.hetzner.com/cloud/block-storage)]. Size **10 GB – 10 TB**, 1 GB steps, max **16 volumes/server**, 10 TB total; up to 5000 IOPS / 200 MB/s sustained. **Volumes are excluded from server backups/snapshots.** ([docs](https://docs.hetzner.com/cloud/volumes/overview/))

## 7. Floating IPs — [VERIFIED](https://docs.hetzner.com/cloud/floating-ips/overview/)

- IPv4 **€3.00/mo** (€0.00446/h); IPv6 **€1.00/mo**.
- Freely assignable/unassignable **at any time, no power-off**, across servers in the same **network zone + project**; requires the server to already have a Primary IP of the same type; max **20 Floating IPs per server**.
- This is the correct tool for a stable public egress IP under carrier IP allowlisting.

## 8. Cloud Firewall — [VERIFIED](https://docs.hetzner.com/cloud/firewalls/overview/)

- Free. Stateful packet filter applied at the **hypervisor/virtual NIC**, outside the guest OS (so rules are enforced before the OS sees traffic; you cannot bypass them from inside).
- Rules match **source/destination IPs (CIDR)** + protocol + port range; inbound default-deny (no rule ⇒ all inbound dropped), outbound default-allow.
- Applied to **servers** or via **label selectors**.
- Limits: **5 firewalls per server**, 50 per project, **500 effective rules per firewall**, 80,000 concurrent / 10,000 new connections per second per server.
- [UNVERIFIED/ASSUMPTION] **IPv6 support**: not stated on the public pages I reached; the rule model is generic "IP addresses/CIDR" and the API accepts IPv6 ranges, but confirm in the console before relying on it. **Documented limitation:** firewall is not a DDoS filter and does not rate-limit pps.

## 9. VAT — [VERIFIED](https://docs.hetzner.com/general/billing-and-account-management/billing-at-hetzner/value-added-tax/)

Hetzner Online GmbH, Gunzenhausen, VAT Reg. DE 812871812. Net prices identical for all customers; VAT depends on the customer's country:

- German customers: **19%**.
- **EU member state with a valid VAT ID: reverse charge, no German tax.**
- **EU member state without a valid VAT ID: VAT of the customer's own country** — **Austria 20.00%**.
- Non-EU: generally no VAT (CH/UK/US/… exceptions listed on the page).

⇒ Austrian business **with** VAT ID: 0% VAT. Austrian customer **without** VAT ID: **20%**, not 19%.

## 10. OS images — partially unverified

[VERIFIED] Hetzner explicitly does not offer end-of-life OSes and deprecates images ahead of EOL, keeping deprecated images ≥3 months ([server FAQ](https://docs.hetzner.com/cloud/servers/faq/)). Debian 12 would now be past its useful life; expect **Debian 13** and **Ubuntu 24.04 LTS** (and newer) as current.
[UNVERIFIED] The authoritative image catalogue is only reachable in the Hetzner Console / authenticated `GET /images`; no public static list exists, so exact versions cannot be verified from hetzner.com.
Relevant constraint: Hetzner cloud VMs are KVM guests with stock distribution kernels — FreeSWITCH and Coturn need no out-of-tree modules; only `nf_conntrack`/`sctp`-style extras would need the `linux-image-generic` extras package.

## 11. Limits, DDoS, AUP

- IP limits: 1 Primary IPv4 + 1 Primary IPv6 per server; **20 Floating IPs per server**; firewalls 5/server.
- [UNVERIFIED] **Per-type Gbit/s bandwidth and packet-per-second limits are not published** on hetzner.com or docs.hetzner.com. Do not size on a documented pps figure — benchmark.
- [VERIFIED] **DDoS protection** is automated, free, always-on. It scrubs known patterns: _"DNS reflection, NTP reflection, and **UDP floods on port 80**"_, plus SYN/DNS floods and invalid packets; Hetzner states _"Your traffic is usually not affected"_ ([DDoS page](https://www.hetzner.com/unternehmen/ddos-schutz/)). Note the risk for RTP/STUN: scrubbing is triggered by attack signatures, so a spoofed-UDP flood aimed at your media ports can cause collateral filtering of legit UDP. Mitigations: non-standard RTP range, separate Coturn IP, monitor.
- [VERIFIED] **AUP** ([System Policies](https://www.hetzner.com/rechtliches/cloud-server/)): prohibited = crypto mining, **scanning foreign networks/IPs**, and **using fake source IPs**. **No clause prohibits SIP/VoIP or UDP services.** SLA 99.9%/month, credit-only. The "fake source IP" clause is the one to respect in TURN config (`external-ip`, no spoofed relay addresses). Related guidance: [securing open reflectors](https://docs.hetzner.com/robot/dedicated-server/troubleshooting/securing-open-reflectors/).

## 12. Ports

[VERIFIED] **Ports 25 and 465 are blocked by default on all cloud servers.** Unblock requires a limit request after one month + first paid invoice, approved case-by-case. **Port 587 is open** ([FAQ](https://docs.hetzner.com/cloud/servers/faq/)).
[UNVERIFIED/ASSUMPTION] Binding arbitrary UDP ranges (RTP 10000–20000, TURN 49152–65535) is not restricted by documented policy — no published ACL beyond firewall rules; assume allowed.

## 13. IaC tooling

- [VERIFIED] Terraform/OpenTofu provider **`hetznercloud/hcloud` v1.71.0** (published 2026-12-02) — [registry](https://registry.terraform.io/providers/hetznercloud/hcloud/latest).
- [VERIFIED] Ansible collection **`hetzner.hcloud` v7.3.0** — [Galaxy](https://galaxy.ansible.com/ui/repo/published/hetzner/hcloud/).

## 14. Sizing for 10 concurrent mixed G.711u calls, all recorded, 40% TURN-relayed

**Assumptions.** PCMU, 20 ms ptime → 50 pps/direction; 160 B payload + 40 B RTP/UDP/IP ≈ 200 B ⇒ **~80 kbit/s per direction, ~160 kbit/s per call**; 10 calls ⇒ **~1.6 Mbit/s and ~1,000 pps** — trivial for any plan. 4 relayed calls add one extra send+receive copy (~0.64 Mbit/s). Traffic: ~1,200 call-hours/mo (10 × 4 h/day) ⇒ **~0.1–0.2 TB/mo**, an order of magnitude under the 20 TB allowance ⇒ **traffic overage €0** even at 24/7 (~0.8 TB). Recordings dominate storage: µ-law WAV ≈ **29 MB per call-hour per leg** ⇒ ~69 GB/mo at 1,200 call-hours (2 legs); compress to Opus or keep 30–90 days on a Volume.

**Why raw vCPU count cannot guarantee a call count.** On CX/CPX the vCPU is a _burstable share_ with steal from neighbours, so pps/IRQ handling and timer latency vary run to run; call quality degrades through **jitter and buffer underruns**, not through CPU saturation. Capacity is bounded by: timer/scheduler latency, per-call single-threaded work, disk write latency while recording N channels, conntrack/pps, and network path — not vCPU count. Only a benchmark on the specific plan gives a number; 10 calls is nowhere near CPU-bound on any current plan, so **choose for latency isolation, not cores**.

| Profile                | Build                                                                                                                                      | €/mo net   | +20% AT VAT | €/mo gross |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ----------- | ---------- |
| **Dev/local**          | CPX22 (2/4/80) 19.99 + IPv4 0.50 + backups 4.00 + 50 GB vol 2.86                                                                           | **27.35**  | 5.47        | **32.82**  |
| **Initial production** | CPX32 (4/8/160) 35.99 + IPv4 0.50 + backups 7.20 + Floating IPv4 3.00 + 200 GB vol 11.44                                                   | **58.13**  | 11.63       | **69.76**  |
| **Growth**             | CCX23 (4 ded./16/160) 86.49 for FreeSWITCH + CPX22 19.99 for Coturn + 2× IPv4 1.00 + backups 21.30 + Floating IPv4 3.00 + 500 GB vol 28.60 | **160.38** | 32.08       | **192.46** |

Reverse charge (valid VAT ID): pay the **net** column. Recommended: start on **CPX32 / nbg1** with a Floating IPv4 reserved for egress, then move FreeSWITCH to **CCX23** — and split Coturn onto its own IP (ideally hel1) — when calls exceed ~15 concurrent or when jitter appears under load.
