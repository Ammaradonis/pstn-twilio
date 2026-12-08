# SignalWire platform (`/signalwire`)

A third, independent calling platform beside the Twilio console and the FreeSWITCH + BulkVS
softphone. It is **not a migration** and never takes over either existing system.

**Status on 2026-12-08 (19:40 UTC): live and enabled.** API on Fly (`pstn-signalwire-api`), call
server on its own Hetzner host (2.31.101.163), page at https://bestsoftphone.site/signalwire. Real-browser
registration, TURN and two-way audio (echo test) are verified on production; the first PSTN call
is still open (the approved destination could not answer). See [11-FINAL-REPORT](11-FINAL-REPORT.md).

| Read                                                      | For                                             |
| --------------------------------------------------------- | ----------------------------------------------- |
| [00-AUDIT](00-AUDIT.md)                                   | what exists, what was inspected, the boundary   |
| [01-ARCHITECTURE](01-ARCHITECTURE.md)                     | components, contracts, call flow, state machine |
| [02-ACCOUNT-READINESS](02-ACCOUNT-READINESS.md)           | the SignalWire account, read-only facts         |
| [03-RESOURCE-COST-DNS-PLAN](03-RESOURCE-COST-DNS-PLAN.md) | what would be created, what it costs, DNS       |
| [06-APPROVALS](06-APPROVALS.md)                           | every step that needs the owner's explicit OK   |
| [07-RUNBOOK](07-RUNBOOK.md)                               | bring-up order once approved                    |
| [08-ROLLBACK](08-ROLLBACK.md)                             | turning it off, layer by layer                  |
| [10-GATES](10-GATES.md)                                   | the readiness matrix                            |
| [11-FINAL-REPORT](11-FINAL-REPORT.md)                     | sections A–G and the eight readiness answers    |

Code: `apps/api/src/signalwire/`, `apps/api/src/signalwire-{main,app.module}.ts`,
`apps/web/src/signalwire/`, `packages/shared/src/signalwire/`, `infra/signalwire/`,
`deploy/signalwire/`.
