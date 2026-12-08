# 03 — Resources, cost and DNS plan

Nothing below exists yet. Rates are quoted from SignalWire's pricing pages (read 2026-12-07) or
marked as not documented; nothing is estimated where a rate is unknown.

## Resources that would be created

| #   | Resource                                                                | Where                                  | Created by                                                           | Approval        |
| --- | ----------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------- | --------------- |
| R1  | 15 `signalwire_*` tables + 4 enums                                      | Supabase Postgres (existing DB)        | migration `20261208120000_signalwire_platform`                       | A-1             |
| R2  | Fly app `pstn-signalwire-api` (1 machine, 512 MB, iad)                  | Fly.io                                 | `fly apps create` + `fly deploy --config deploy/signalwire/fly.toml` | A-2             |
| R3  | Fly secrets (`JWT_SECRET`, `DATABASE_URL`, `REDIS_URL`, `SIGNALWIRE_*`) | Fly                                    | `fly secrets set`                                                    | A-2             |
| R4  | Hetzner server + primary IPv4 + cloud firewall + SSH key                | Hetzner (separate project recommended) | `infra/signalwire/terraform`                                         | A-3             |
| R5  | DNS records (below)                                                     | bestsoftphone.site zone                | DNS provider                                                         | A-7             |
| R6  | Let's Encrypt certificate (2 names)                                     | the new host                           | `infra/signalwire/tls/issue.sh`                                      | A-7 (after DNS) |
| R7  | SignalWire SIP endpoint, Send As = the verified caller ID               | SignalWire dashboard                   | operator                                                             | A-4             |
| R8  | (only if R7's Send As is refused) a SignalWire local number             | SignalWire                             | operator                                                             | A-6             |
| R9  | CSP `connect-src` addition                                              | `apps/web/public/_headers`             | code change, ships with the site                                     | A-8             |

## DNS

| Name                                 | Type                                  | Value                                  | Proxy                                                            |
| ------------------------------------ | ------------------------------------- | -------------------------------------- | ---------------------------------------------------------------- |
| `signalwire-api.bestsoftphone.site`  | CNAME (or A/AAAA per `fly certs add`) | `pstn-signalwire-api.fly.dev`          | DNS only, like `api.bestsoftphone.site`                          |
| `sip-signalwire.bestsoftphone.site`  | A                                     | the new host's IPv4 (terraform output) | **DNS only** — port 7443 and SIP cannot go through an HTTP proxy |
| `turn-signalwire.bestsoftphone.site` | A                                     | same IPv4                              | **DNS only** — TURN is UDP/TCP                                   |

No existing record changes. `api.`, `sip.` and the site itself are untouched.

## CSP change (A-8)

Append to `connect-src` in `apps/web/public/_headers`:
`https://signalwire-api.bestsoftphone.site wss://signalwire-api.bestsoftphone.site wss://sip-signalwire.bestsoftphone.site:7443`.
Until then the portal's Diagnostics page shows "blocked by Content-Security-Policy". The web build
needs no env change: `VITE_SIGNALWIRE_API_BASE_URL` defaults to
`https://signalwire-api.bestsoftphone.site/api`.

## Cost

| Category                         | Amount                                                                                                                                                                                                          | Source                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| One-time setup                   | none required. Leaving trial mode (if the space is in it) needs ≥ $5 of **credit**, which is then spent on calls. Let's Encrypt is free.                                                                        | SignalWire trial-mode doc          |
| Monthly infrastructure — Hetzner | server type `cx23` (default, 2 vCPU/4 GB): **price to confirm at `terraform plan` time** with `hcloud server-type describe cx23`; primary IPv4 €0.50/month (as recorded for the BulkVS host on 2026-12-06)      | Hetzner console                    |
| Monthly infrastructure — Fly     | one 512 MB machine, always on: **per Fly's price list at deploy time** (not looked up)                                                                                                                          | Fly                                |
| SignalWire number rental         | $0 with the verified caller ID; $0.50/month only if a local number is needed (R8)                                                                                                                               | SignalWire pricing                 |
| Inbound minutes                  | $0: inbound is not enabled (no number)                                                                                                                                                                          | —                                  |
| Outbound minutes                 | SIP leg $0.0030/min + PSTN local $0.0080/min = **$0.0110/min** — the sum is an inference from SignalWire's "each leg is billed on its own"; billing increment not documented                                    | SignalWire pricing + call-legs doc |
| Recording / storage              | $0: recording is off. (If ever enabled: $0.0020/min recording API; storage price not documented)                                                                                                                | SignalWire pricing                 |
| TURN bandwidth                   | no per-GB charge expected within the server's included traffic (confirm the plan's allowance). G.711 is ~87 kbit/s per direction with overhead, ~39 MB per direction per hour, only for calls that need a relay | arithmetic                         |
| Other variable                   | E911 $0.75/month per number (not used); an unregistered 911 call $100 (blocked); CNAM lookup $0.008 (not used); Opus transcoding at SignalWire $0.006–0.012/min (not used: G.711 to SignalWire)                 | SignalWire pricing / E911 doc      |

Example: 300 outbound minutes a month ≈ 300 × $0.0110 = **$3.30** in SignalWire usage, plus the
server, IP and Fly machine.
