# Firewall matrix

The authoritative table. Three layers implement it, and all three matter:

1. **Hetzner Cloud Firewall** — at the hypervisor, outside the guest OS
   (`infra/hetzner/terraform/main.tf`).
2. **nftables** in the guest (`nftables.conf` in this directory).
3. **FreeSWITCH ACLs** (`infra/freeswitch/conf/autoload_configs/acl.conf.xml`).

A rule is only as strong as its weakest layer, and each layer is one editing mistake away
from being absent. That is why the same intent appears in all three.

---

## Inbound

| Source                  | Dest   | Proto | Port        | Reason                                                           | Public? | Carrier-restricted? | Dynamic? |
| ----------------------- | ------ | ----- | ----------- | ---------------------------------------------------------------- | ------- | ------------------- | -------- |
| Admin VPN / fixed IP    | server | TCP   | 22          | SSH administration                                               | **No**  | n/a                 | No       |
| Any (browsers)          | server | TCP   | 7443        | SIP over **WSS** — the only browser signalling port              | Yes     | n/a                 | No       |
| Verified BulkVS sources | server | UDP   | 5060        | Carrier SIP (IP-authenticated trunk)                             | No      | **Yes**             | No       |
| Verified BulkVS sources | server | TCP   | 5060        | Carrier SIP over TCP, if UDP is filtered                         | No      | **Yes**             | No       |
| Any (peers)             | server | UDP   | 16384-16584 | RTP media. Narrow window, not a /16                              | Yes     | partially¹          | No       |
| Any (browsers)          | server | UDP   | 3478        | STUN + TURN                                                      | Yes     | n/a                 | No       |
| Any (browsers)          | server | TCP   | 3478        | TURN over TCP (UDP-blocked networks)                             | Yes     | n/a                 | No       |
| Any (browsers)          | server | TCP   | 5349        | TURN over TLS                                                    | Yes     | n/a                 | No       |
| Any (browsers)          | server | UDP   | 5349        | TURN over DTLS                                                   | Yes     | n/a                 | No       |
| Any (browsers)          | server | TCP   | 443         | TURN over TLS on 443, for networks permitting nothing else²      | Yes     | n/a                 | No       |
| Any (peers)             | server | UDP   | 49160-49200 | TURN relay allocations (41 ports ≈ 20 relayed calls)             | Yes     | n/a                 | No       |
| Any                     | server | ICMP  | —           | Path MTU discovery; without it a large DTLS handshake blackholes | Yes     | n/a                 | No       |

¹ RTP is restricted in the _carrier_ direction by FreeSWITCH refusing to bridge an
untrusted INVITE, not by a port rule: the carrier's media addresses are **not published**
(see below), so a source-IP rule on RTP is not buildable today.

² Safe **only** because no other service on this host binds TCP 443. The web app is served
by Cloudflare Pages. If a reverse proxy is ever added here, this rule and
`alt-tls-listening-port` must move.

## Explicitly NOT open

| Port                               | Why not                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **8021**                           | FreeSWITCH Event Socket. Full call control. Binds `127.0.0.1`; reached only by the bridge on the same host.              |
| 3000 (or any API port)             | The API runs on Fly.io. There is no inbound management port on this host.                                                |
| 5060 from anything but the carrier | An open SIP port on a public host is scanned and attacked within minutes.                                                |
| 5061 (SIP TLS)                     | BulkVS documents **no** TLS/5061 and publishes no `_sips._tcp` SRV record. Opening it would be an unused attack surface. |
| 5066 (unsecured WS)                | A `ws://` SIP connection puts a digest credential on the wire in clear text. Never offered.                              |
| 25, 465                            | Blocked by Hetzner by default; not needed.                                                                               |
| **911 / any outbound emergency**   | Not a firewall matter: the dialplan refuses emergency numbers outright (AD-4).                                           |

## Address planes — do not confuse them

The requirements document warned that these get conflated. They are five different things:

| #   | Address                                  | Where it comes from                                 | What it is for                                                                                                                                              |
| --- | ---------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | **Hetzner egress IP**                    | the server's own address, or the Floating IP        | **The address BulkVS allowlists.** Must be verified with `curl ifconfig.me` on the host, not assumed from the Terraform output.                             |
| B   | **FreeSWITCH public advertised address** | `SOFTPHONE_PUBLIC_IP` → `ext-sip-ip` / `ext-rtp-ip` | What FreeSWITCH puts in SDP `c=` and Contact. Must equal A, or the carrier is told to send media to an unreachable address and calls are silent or one-way. |
| C   | **BulkVS signalling sources**            | the BulkVS **portal**                               | What the 5060 rules admit.                                                                                                                                  |
| D   | **BulkVS media (RTP) addresses**         | **not published anywhere**                          | Which is why RTP cannot be source-restricted today. Ask BulkVS; until then RTP is open on a narrow port range.                                              |
| E   | **Browser media addresses**              | the browser, via ICE                                | Arbitrary, change on every network switch, and frequently CGNAT. Cannot be allowlisted. This is exactly why TURN exists.                                    |

## BulkVS address discrepancy — read this before opening 5060

BulkVS's own documentation is internally inconsistent. Three FAQ pages give three
different lists:

- the outbound FAQ lists `199.255.157.198`, `162.249.171.198`, `69.12.88.198`, `76.8.29.198`
- the inbound FAQ lists `162.249.171.198`, `23.190.16.198`, `76.8.29.198`
- the "IP addresses" FAQ lists the same three as the inbound page and says to send outbound
  there too

Live DNS on the verification date resolved `_sip._udp`/`_sip._tcp` SRV records to
`nyc-198=162.249.171.198`, `dal-198=76.8.29.198`, `la-198=23.190.16.198`, while
`199.255.157.198` has PTR `ncs.bulkvs.com`. There is no `_sips._tcp` record.

**Therefore:** the firewall's carrier list must be taken from the BulkVS **portal's**
current account configuration, and any discrepancy must be raised with BulkVS support
before port 5060 is opened. Do not copy a list from this document, from a web page, or from
another guide. `carrier_cidrs` defaults to empty precisely so that this decision cannot be
made by accident.

## Ring-fencing the RTP window

`16384-16584` is 201 ports ≈ 100 concurrent calls at two ports each, far beyond the
initial sizing. It is narrow so that the rule can be read and reviewed, and so that a
spoiled-UDP flood at a non-standard port range is less likely to be collateral-filtered by
Hetzner's DDoS protection (which explicitly documents scrubbing of UDP floods).

If concurrency ever approaches the limit, widen in documented steps and update all three
layers in the same change.
