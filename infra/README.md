# Infrastructure

Everything needed to run the FreeSWITCH + BulkVS softphone platform, as code. **Nothing here
has been provisioned.** No server exists, no carrier trunk exists, no DNS record has been added.

```
infra/
  freeswitch/          media server: Dockerfile, configuration, health check
  coturn/              STUN/TURN configuration and the reasoning behind it
  compose/             local development stack (FreeSWITCH + Coturn + the bridge)
  hetzner/
    terraform/         server, IPs, volume, firewall — safe to plan, never applied
    ansible/           provisioning; the only component that writes secrets
    firewall/          the authoritative matrix, plus the in-guest nftables rules
```

## Where to read first

| If you want to…                    | Read                                         |
| ---------------------------------- | -------------------------------------------- |
| understand the whole system        | `../docs/softphone/01-ARCHITECTURE.md`       |
| know what it costs and what to buy | `../docs/softphone/06-PURCHASE-READINESS.md` |
| actually deploy it                 | `../docs/softphone/07-DEPLOYMENT-RUNBOOK.md` |
| understand the firewall            | `hetzner/firewall/matrix.md`                 |
| turn it off again                  | `../docs/softphone/08-ROLLBACK.md`           |
| know what is NOT proven            | `../docs/softphone/05-TEST-REPORT.md` §5     |

## The three facts that shape every file here

**1. FreeSWITCH has no TURN client.** It is a full ICE agent in its own core and advertises only
host and server-reflexive candidates. TURN is used by the _browser_. Configuring a TURN client on
the media server is not a thing that exists, and the TURN credentials are issued by the API, not
configured here.

**2. No inbound management port exists.** The Event Socket binds `127.0.0.1`. The bridge dials
the API; the API never dials the media server. That is why `hcloud/terraform` has no rule for
8021 and why the API has no ESL client at all.

**3. nbg1 is the only German location that carries CPX22 and larger plus every CCX type.**
`fsn1` has only CPX02/CPX12; `hel1` is Helsinki. The sizing recommendation assumes Nuremberg.

## Configuration conventions

- **No secret is committed.** Templates carry `__PLACEHOLDER__` tokens or Jinja variables.
  `gen-dev-config.sh` refuses to write a file with a placeholder left in it, and the
  FreeSWITCH entrypoint refuses to start without its four required variables.
- **No imaginary address.** `SOFTPHONE_PUBLIC_IP` must be supplied and is verified against
  `curl https://ifconfig.me` on the host (runbook §5). Nothing defaults it to a plausible-looking
  value.
- **Fail closed.** An empty carrier ACL denies everything; a missing XML-curl secret refuses
  every directory lookup; an unparseable bridge request is rejected. The failure mode is "calling
  stops", never "calling works without authentication".

## Cost, as of 2026-12-06

| Item          | Net €/month |
| ------------- | ----------- |
| CPX32 (nbg1)  | 35.99       |
| Primary IPv4  | 0.50        |
| Floating IPv4 | 3.00        |
| Backups       | 7.20        |
| Volume 200 GB | 11.44       |
| **Total**     | **58.13**   |

Austrian VAT at 20 % applies without a VAT ID (€69.76); a VAT ID gives reverse charge (€58.13).
Verified prices and the full sizing table: `../docs/softphone/reference/hetzner-sizing.md`.

## Safe commands

```bash
# Inspect and plan — these cost nothing and change nothing.
cd infra/hetzner/terraform && terraform init && terraform validate && terraform plan

# Check the dev stack builds its configuration without starting anything.
cd infra/compose && cp .env.example .env && ./gen-dev-certs.sh && ./gen-dev-config.sh
docker compose config     # validates the compose file; provisions nothing
```

## Commands that create billable resources

```bash
terraform apply            # a server, IPs and a volume
# anything that creates a Hetzner resource, a DID, or a SIP trunk
```

**These require written authorisation from the operator.** Nothing in this repository, no
workflow, and no script invokes `terraform apply`.
