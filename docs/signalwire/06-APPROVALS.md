# 06 — Approvals required

Each step below changes something outside the repository, costs money, or affects production.
Each needs the owner's explicit "yes" for that step; approving one does not approve the next.

Status (2026-12-08 20:30 UTC):

- **A-1** approved and applied (evidence in 11-FINAL-REPORT §B).
- **A-2** approved and done: `pstn-signalwire-api` lives in a **separate Fly account, org
  `goftheweek`** (the org holding `pstn-twilio-api` is locked by a GitHub-SSO setting); deploy token
  env.txt `FLY_SIGNALWIRE_API_TOKEN`. Secrets set, deployed (`--ha=false`, 1 machine).
- **A-3** approved and done: `pstn-signalwire-media` 2.31.101.163 (cx23, fsn1, delete protection),
  firewall `pstn-signalwire-fw` + host nftables. It sits in the **same Hetzner project** as the BulkVS
  host (the only project token available); it shares nothing else with it.
- **A-4** approved and done: SIP endpoint `pstn-signalwire-main`, Send As = the verified caller ID.
- **A-5** not approved and not needed so far: SignalWire carried a PSTN leg to an unverified number.
- **A-6** not needed: SignalWire accepted the verified caller ID as Send As.
- **A-7** approved and done: 4 new DNS-only records (`signalwire-api` A + AAAA → Fly's shared IPs;
  `sip-signalwire` A and `turn-signalwire` A → 2.31.101.163); no existing record changed. Let's
  Encrypt certificate on the host (ACME account without an e-mail) + Fly certificate for
  `signalwire-api`.
- **A-8** approved and done: the CSP line shipped with commit `fa80d67` (CF Pages, verified live).
- **A-9** approved and done: `SIGNALWIRE_PLATFORM_ENABLED=true`.
- **A-10** done. The approved attempt to the owner's Twilio 667 line (18:58 UTC) was declined
  with SIP 603, $0.00, because that Twilio account is inactive. The owner then placed a call
  themselves (19:44 UTC, to …3795): answered by a person, 36 s, $0.0051 (11-FINAL-REPORT §D).
- **Hang-up fix** (owner: "fix it first", 2026-12-08 ~20:00 UTC; applied 20:05): TCP 5093 admits
  SignalWire's signalling addresses only (host nftables set `signalwire_sip4`, refreshed from DNS
  every 15 min; Hetzner rule 5093/tcp IPv4), gateway `contact-host` = our certificate's name.
  A bounded SIP trace of the carrier profile runs until 22:07 UTC to confirm it on the next call.
- **A-11** not approved.

| ID   | Action (exact)                                                                                                                                                                                                                         | Impact                                                                                                                                     | Cost                            | Reversible by                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------ |
| A-1  | Apply migration `20261208120000_signalwire_platform` to Supabase: either the next `pstn-twilio-api` deploy (its `release_command` runs `prisma migrate deploy`) or `pnpm --filter @pstn-twilio/api exec prisma migrate deploy` by hand | Creates 15 empty `signalwire_*` tables + 4 enums. Touches no existing table (CREATE only, no FK to existing tables; tested).               | $0                              | dropping the 15 tables + 4 enums (08-ROLLBACK §4)            |
| A-2  | `fly apps create pstn-signalwire-api`, `fly secrets set --app pstn-signalwire-api --stage …` (list in 07-RUNBOOK §2), `fly deploy --config deploy/signalwire/fly.toml --dockerfile deploy/signalwire/api.Dockerfile --remote-only`     | New app `pstn-signalwire-api`, `SIGNALWIRE_PLATFORM_ENABLED=false` at first. No effect on `pstn-twilio-api`.                               | 1 always-on 512 MB machine      | `fly apps destroy pstn-signalwire-api`                       |
| A-3  | `terraform apply` in `infra/signalwire/terraform` (with a new SSH key and the admin CIDR)                                                                                                                                              | New server + IPv4 + firewall. Nothing on the BulkVS host.                                                                                  | Hetzner `cx23` + €0.50/month IP | `terraform destroy` (delete protection must be lifted first) |
| A-4  | In the SignalWire dashboard: create one SIP endpoint, **Send As = the verified caller ID (…4041)**, encryption required, codecs PCMU/PCMA                                                                                              | First SignalWire resource. Its username/password go only into `/opt/pstn-signalwire/freeswitch/conf/gateways/sw_main.xml` on the new host. | $0 to create                    | delete the endpoint                                          |
| A-5  | Only if the space is in trial mode: add a card and ≥ $5 credit                                                                                                                                                                         | Removes trial restrictions (SIP endpoints can call out)                                                                                    | ≥ $5 credit                     | — (credit is spent on calls)                                 |
| A-6  | Only if SignalWire refuses a verified caller ID as Send As: buy one local number                                                                                                                                                       | A new caller ID (attestation C until vetted)                                                                                               | $0.50/month                     | release after 30 days                                        |
| A-7  | Create the 3 DNS records in 03 §DNS; then run `infra/signalwire/tls/issue.sh`                                                                                                                                                          | New names only; no existing record changes                                                                                                 | $0                              | delete the records; `certbot delete`                         |
| A-8  | Add the three origins to CSP `connect-src` (03 §CSP)                                                                                                                                                                                   | Lets the site reach the SignalWire API. Ships on the next CF Pages build.                                                                  | $0                              | revert the line                                              |
| A-9  | Set `SIGNALWIRE_PLATFORM_ENABLED=true` on `pstn-signalwire-api`                                                                                                                                                                        | Enables registration and calling for OWNER (and granted users)                                                                             | —                               | set it back to `false`                                       |
| A-10 | **First PSTN call:** one call from the portal to a number the owner names, using caller ID …4041                                                                                                                                       | First carrier traffic and first spend (~$0.011/min)                                                                                        | cents                           | —                                                            |
| A-11 | Anything later: inbound number, E911 address, recording, international, raising limits, rotating credentials                                                                                                                           | each is its own decision                                                                                                                   | varies                          | —                                                            |

Not requested and not planned: any change to Twilio, BulkVS, the BulkVS host, `api.`/`sip.` DNS,
existing Fly apps, CF Pages settings, or existing credentials.
