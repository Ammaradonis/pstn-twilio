# Hetzner Cloud — Terraform

**This directory is safe to inspect and plan. Nothing here has been applied.**

Read the whole of this file before running anything. The single most important sentence
in it is: **do not run `terraform apply` until the operator has authorised the spend.**
See `docs/softphone/06-PURCHASE-READINESS.md`.

## What this provisions

| Resource                              | Why                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| 1 × `hcloud_server` (`CPX32`, `nbg1`) | FreeSWITCH + Coturn + the bridge                                                        |
| 1 × `hcloud_primary_ip` (IPv4)        | The server's own address                                                                |
| 1 × `hcloud_floating_ip` (IPv4)       | A **stable** egress address for the BulkVS allowlist that survives replacing the server |
| 1 × `hcloud_volume`                   | Recording spool, so a rebuild does not lose un-uploaded audio                           |
| 1 × `hcloud_firewall`                 | The host-level guard, applied outside the guest OS                                      |

## Why a Floating IP as well as a Primary IP

BulkVS authenticates the trunk by **source IP**. The IP is therefore part of the account
configuration, not an implementation detail.

A Primary IP can be reassigned to a replacement server, but doing so requires the server to
be **powered off**, and it is attached to a specific server. A Floating IP can be moved
between servers **without powering anything off**. So:

- the Floating IP is the address the carrier is told to trust;
- the Primary IP is what the server actually binds;
- a rebuild is: create the new server, move the Floating IP, destroy the old one.

That choice is worth €3/month because it turns an IP-allowlist change at the carrier (which
is a support ticket and a propagation wait) into a local operation.

## Why `CPX32` and not something bigger, or smaller

From `docs/softphone/reference/hetzner-sizing.md` (prices verified 2026-12-06):

| Profile                | Build                                                              | Net €/mo  |
| ---------------------- | ------------------------------------------------------------------ | --------- |
| Development            | CPX22 + 50 GB volume                                               | 27.35     |
| **Initial production** | **CPX32 + Primary IPv4 + Floating IPv4 + backups + 200 GB volume** | **58.13** |
| Growth                 | CCX23 + CPX22 (split Coturn) + 500 GB volume                       | 160.38    |

The reason the recommendation is not "the cheapest thing that has enough vCPU" is that
**vCPU count does not determine call quality on a shared-core plan.** CX/CPX vCPUs are a
burstable share with neighbour steal, so call quality degrades through jitter and timer
inaccuracy before it degrades through CPU saturation. `CPX32` (4 vCPU, 8 GB) gives enough
headroom that a noisy neighbour is unlikely to be the cause of an audio problem; `CCX23`
(dedicated vCPU) is the fix if it ever is.

No simultaneous-call figure is asserted here. The benchmark procedure is in
`docs/softphone/07-DEPLOYMENT-RUNBOOK.md` §7, and the number it produces is the one to
quote.

## Usage

```bash
cd infra/hetzner/terraform
cp terraform.tfvars.example terraform.tfvars    # then edit; no secrets required
terraform init
terraform validate
terraform plan                                  # ALWAYS plan first
# terraform apply        # <-- do NOT run without written authorisation
```

`terraform.tfvars` is git-ignored. The SSH key is referenced by name, not embedded.

## What is deliberately NOT here

- **No DNS.** Cloudflare owns the zone; the A records are a documented manual step
  (`docs/softphone/07-DEPLOYMENT-RUNBOOK.md` §3) so a Terraform run cannot take the live
  site's DNS with it.
- **No secrets.** Cloud-init installs Ansible's prerequisites only. Every secret is
  supplied by Ansible from an encrypted source at deploy time.
- **No `terraform apply` in CI.** The workflow file does not exist on purpose.
