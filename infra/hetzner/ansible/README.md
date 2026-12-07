# Ansible — provisioning the softphone media server

Idempotent, secret-free in the repository, and safe to re-run. It is the only component
that writes configuration and secrets onto the server.

## What it does, in order

1. **Hardening** — SSH key-only, UFW/nftables applied, unattended upgrades, fail2ban on SSH.
2. **Filesystem** — format and mount the recording spool volume (only if it is not already
   formatted; the play refuses to reformat a volume that has files on it).
3. **FreeSWITCH** — install the pinned release (`v1.11.4`), install the configuration from
   `infra/freeswitch/conf`, install the TLS material, create the spool directories with the
   right ownership.
4. **Coturn** — install, render the config from the template, install the same TLS material.
5. **Bridge** — install `apps/fs-agent` as a systemd unit with a hardened unit file.
6. **Verification** — run the readiness checks and fail the play if any gate is unhealthy.

## Secrets

Supplied at run time, never stored in the repository and never in `group_vars`:

| Variable                                                | Source                                            |
| ------------------------------------------------------- | ------------------------------------------------- |
| `vault_esl_password`                                    | `ansible-vault` encrypted file, or `--extra-vars` |
| `vault_bridge_secret`                                   | same                                              |
| `vault_xml_curl_secret`                                 | same                                              |
| `vault_turn_shared_secret`                              | same                                              |
| `vault_r2_access_key_id` / `vault_r2_secret_access_key` | same                                              |

The playbook **fails** if any of them is undefined, rather than writing an empty value.
This matters: an empty Event Socket password means `auth ` on a loopback port, and an empty
TURN secret means no relay.

## Deliberately not automated

- **DNS.** Cloudflare owns the zone and the live site's records. Two A records are a manual,
  documented step (`07-DEPLOYMENT-RUNBOOK.md` §3) so a playbook run cannot take the site
  down.
- **Certificate issuance.** The play installs certificates that already exist; it does not
  run ACME against a live domain. `07-DEPLOYMENT-RUNBOOK.md` §4 covers issuance and renewal.
- **BulkVS portal configuration.** A human task with a support workflow, not an API call
  this repository is authorised to make.
- **`terraform apply`.** Not invoked from here or from CI.

## Usage

```bash
cd infra/hetzner/ansible
cp inventory.example.yml inventory.yml      # fill in the host from `terraform output`
ansible-galaxy collection install hetzner.hcloud
ansible-playbook playbook.yml --check --diff      # always dry-run first
ansible-playbook playbook.yml
```

`inventory.yml` is git-ignored.
