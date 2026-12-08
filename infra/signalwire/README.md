# SignalWire media host — infrastructure as code

**Nothing here has been provisioned or applied.** No server, IP, DNS record, certificate,
SignalWire SIP endpoint or phone number exists for this platform. Every step that would create
one is listed in `docs/signalwire/06-APPROVALS.md` and needs the owner's explicit approval.

This tree is the SignalWire platform's own switch. It is **not** the BulkVS softphone host
(`infra/freeswitch`, `infra/hetzner`, `infra/coturn`, `infra/compose`, server 2.31.210.157),
and it shares nothing with it:

| Concern            | BulkVS host (untouched)                     | SignalWire host (this tree)                                             |
| ------------------ | ------------------------------------------- | ----------------------------------------------------------------------- |
| Server / IP        | existing Hetzner box                        | new server, own primary IPv4 (terraform)                                |
| Terraform state    | `infra/hetzner/terraform`                   | `infra/signalwire/terraform` (separate)                                 |
| SSH key            | `~/.ssh/hetzner_key`                        | a new key for this host only                                            |
| FreeSWITCH image   | `pstn-softphone/freeswitch`                 | `pstn-signalwire/freeswitch` (own Dockerfile)                           |
| Config tree        | `infra/freeswitch/conf`                     | `infra/signalwire/freeswitch/conf`                                      |
| Browser profile    | `internal`, context `softphone-internal`    | `signalwire_browser`, context `signalwire_users`                        |
| Carrier            | `bulkvs` gateway, IP-auth, UDP 5060 inbound | `sw_*` gateways, outbound TLS registration, **no inbound carrier port** |
| Directory/dialplan | `/api/softphone/*` on the Twilio API app    | `/api/signalwire/fs/*` on the SignalWire API app                        |
| CDRs               | ESL via the bridge                          | `mod_json_cdr` → `/api/signalwire/fs/cdr`                               |
| RTP window         | 16384–16584                                 | 20000–20200                                                             |
| TURN               | own coturn, relay 49160–49200               | own coturn, relay 49300–49400, own realm/secret                         |
| Hostnames          | `sip.bestsoftphone.site`                    | `sip-signalwire.` / `turn-signalwire.bestsoftphone.site`                |
| Env names          | `SOFTPHONE_*`, `FREESWITCH_*`               | `SIGNALWIRE_*` only                                                     |

`apps/api/src/signalwire/signalwire-infra.test.ts` enforces the table: it fails if a port window
overlaps, a context or route drifts from the API, an ACL name is undefined, the module lists
disagree, a static dialplan bridges, or a host script reads a non-`SIGNALWIRE_*` variable.

```
infra/signalwire/
  terraform/     server, primary IP, cloud firewall (plan is free; apply is billable)
  freeswitch/    Dockerfile, module list, config tree, entrypoint, healthcheck
    conf/gateways/  host-only gateway files (one per caller ID); only the example is tracked
  coturn/        TURN template + renderer
  agent/         host agent (Python stdlib) + unit tests
  compose/       the three containers, .env.example (names only)
  firewall/      nftables (second layer)
  tls/           Let's Encrypt issuance, deploy hook, idle-time reload timer
```

Call path, once everything is approved and built:

```
browser (/signalwire) ──WSS 7443──▶ signalwire_browser ──xml_curl──▶ SignalWire API
   │  X-SW-Intent                      │ (digest via API directory)    (intent consumed,
   │                                   ▼                               caller ID chosen)
   └──DTLS-SRTP/RTP 20000-20200──▶ FreeSWITCH ──TLS + SRTP──▶ sw_<caller-id> gateway ──▶ SignalWire ──▶ PSTN
                                       │
                                       └──mod_json_cdr──▶ /api/signalwire/fs/cdr (final status)
```

Local checks that need no server: `cd agent && python -m unittest -v` and
`pnpm --filter @pstn-twilio/api exec vitest run src/signalwire`.
