# 07 — Bring-up runbook

Run only the steps whose approval (06-APPROVALS) has been given, in this order. Each step ends
with a check that must pass before the next. **Never** run anything here against the BulkVS host
(2.31.210.157) or with `~/.ssh/hetzner_key`.

## As built (2026-12-08): where reality differed from the plan

Steps 1–8 were run on 2026-12-08 (A-1…A-4, A-7…A-9). Admin access to the new host:
`ssh -i ~/.ssh/signalwire_key -o IdentitiesOnly=yes root@2.31.101.163` (from the admin CIDR only).

- **Fly:** a separate Fly account (org `goftheweek`), token env.txt `FLY_SIGNALWIRE_API_TOKEN`;
  deploy with `--ha=false` (one machine); `DATABASE_URL` carries `connection_limit=2`.
- **Hetzner:** same project as the BulkVS host (the only project token available); image `debian-13`.
  hcloud ≥ 1.71 reads the unattached primary IP back as "unassigned", hence `ignore_changes` on it.
- **Docker on Debian 13:** install `docker-cli` and `docker-buildx` as well (BuildKit is required).
- **nftables:** the file replaces only `table inet signalwire` (never `flush ruleset`, which would
  drop Docker's own tables); its forward chain admits `docker0` so image builds reach the network.
- **Line endings:** `infra/signalwire/**` must stay LF (`.gitattributes`). A CRLF copy breaks every
  shell script and `modules.conf` (the build fails with "MISSING MODULE").
- **FreeSWITCH image:** needs `libminiupnpc-dev`/`libnatpmp-dev` to build. The entrypoint creates
  `agent.pem` (the TLS carrier profile needs it; the TLS deploy hook refreshes it) and
  `/var/lib/freeswitch/certs` (without it, DTLS calls fail `INCOMPATIBLE_DESTINATION`).
- **coturn** logs to stdout (the container has no writable `/var/log`).
- **Port 5093 (added 2026-12-08 20:05 UTC):** SignalWire sends in-dialog requests (BYE,
  re-INVITE) to the gateway's Contact, `<sip:gw+sw_main@sip-signalwire.bestsoftphone.site:5093;transport=tls>`,
  not over the registration connection. With 5093 shut, a far-end hang-up reached the switch only
  after a ~4.7 s fallback. Now nftables admits 5093 only from the set `signalwire_sip4`, which
  `firewall/refresh-signalwire-sip.sh` fills from the names SignalWire documents
  (`sip.`/`relay.`/`firewall.signalwire.com`) plus the space's SIP domain, every 15 min and after
  every nftables load. The Hetzner rule is 5093/tcp IPv4 only. From anywhere else 5093 still drops.
- **nftables.service** was enabled but not running (rules had been loaded with `nft -f`), so
  `systemctl reload nftables` refused. Use `systemctl start nftables` once; reloads work after that.
- **Terraform:** `hcloud_server.media` ignores `user_data` drift. A CRLF checkout of
  `cloud-init.yaml` had planned a **replacement of the running server**. Always read the plan:
  it must say 0 to add, 0 to destroy unless a rebuild is intended.
- **Gateway:** `contact-host=$${signalwire_domain}` (the certificate's name) and no
  `contact-params` (it repeated `transport=tls` in the Contact URI). `caller-id-in-from=false`. SignalWire requires the From user to be the endpoint
  username (a number there is answered 407 on every attempt); callees see the endpoint's Send As.
- **Caller IDs:** any E.164 number SignalWire confirms (the verified one is +43…4041); only
  **destinations** are limited to US/Canada.
- **CDR:** `json_cdr` `encode=true`. With `false`, FreeSWITCH 1.11.4 posted raw JSON labelled as a
  form and the API answered 400 (the host agent re-delivered the stranded record after the fix).
- **ACME:** `issue.sh` without an e-mail argument registers the account without an e-mail.
- **Web:** the SIP runtime ignores a superseded transport. React StrictMode's double mount (dev
  only) had issued a second credential that revoked the one registering.

## 0. Local proof (no approval needed)

```sh
pnpm --filter @pstn-twilio/shared exec vitest run src/signalwire
pnpm --filter @pstn-twilio/api exec vitest run            # whole API suite, Twilio + BulkVS included
pnpm --filter @pstn-twilio/api build:signalwire           # → apps/api/dist/signalwire/signalwire-main.js
pnpm --filter @pstn-twilio/web exec vitest run
cd infra/signalwire/agent && python -m unittest -v
```

## 1. Database (A-1)

Apply the migration (`prisma migrate deploy`). Check: `\dt pstn.signalwire_*` shows 15 tables;
`git diff` of every existing table definition is empty (it is: the migration is CREATE-only).

## 2. API app (A-2)

The app lives in its own Fly account (org `goftheweek`), not beside `pstn-twilio-api`. Run every command
below with `FLY_API_TOKEN` set to env.txt `FLY_SIGNALWIRE_API_TOKEN` (the env.txt `FLY_API_TOKEN` is the
other account's and is refused).

```sh
fly apps create pstn-signalwire-api --org goftheweek   # done 2026-12-08
# Shared infrastructure, same values as pstn-twilio-api (the SignalWire API only reads users).
fly secrets set --app pstn-signalwire-api --stage DATABASE_URL=… REDIS_URL=… JWT_SECRET=…
# SignalWire REST (server-side only), from root .env.
fly secrets set --app pstn-signalwire-api --stage SIGNALWIRE_SPACE=… SIGNALWIRE_PROJECT_ID=… SIGNALWIRE_API_TOKEN=…
# New secrets shared with the SignalWire host only (>= 32 chars, [A-Za-z0-9]).
FS_SECRET="$(openssl rand -base64 48 | tr -d '\n=/+')"
TURN_SECRET="$(openssl rand -base64 48 | tr -d '\n=/+')"
fly secrets set --app pstn-signalwire-api --stage \
  SIGNALWIRE_FS_SHARED_SECRET="$FS_SECRET" SIGNALWIRE_TURN_SECRET="$TURN_SECRET"
fly deploy . --config deploy/signalwire/fly.toml --dockerfile deploy/signalwire/api.Dockerfile --remote-only --ha=false -a pstn-signalwire-api
```

Keep `$FS_SECRET` and `$TURN_SECRET` for step 5 (`fly secrets` never shows them again; generate them on
the operator machine, write them to the host's `signalwire.env` and to Fly in one session).

`SIGNALWIRE_PLATFORM_ENABLED` stays `"false"` (fly.toml). Checks:
`curl https://pstn-signalwire-api.fly.dev/api/signalwire/health` → `{"status":"ok","provider":"SIGNALWIRE","enabled":false,"database":"ok"}`;
`fly status --app pstn-twilio-api` unchanged (same machine versions as before).

## 3. Host (A-3)

`cd infra/signalwire/terraform && terraform init && terraform plan -var admin_cidrs='["<your /32>"]' -var ssh_public_key="$(cat ~/.ssh/signalwire_key.pub)"` → review → `terraform apply`.
Then copy `infra/signalwire/` to `/opt/pstn-signalwire/` on the new host, render
`firewall/nftables.conf` (replace `ADMIN_CIDRS`) into `/etc/nftables.conf`, then install the
SignalWire allowlist and start both:

```sh
cd /opt/pstn-signalwire/firewall
install -m 0755 refresh-signalwire-sip.sh /opt/pstn-signalwire/firewall/refresh-signalwire-sip.sh
install -m 0644 signalwire-sip-allow.service signalwire-sip-allow.timer /etc/systemd/system/
install -D -m 0644 nftables.service.d/signalwire-sip.conf /etc/systemd/system/nftables.service.d/signalwire-sip.conf
systemctl daemon-reload && systemctl enable --now nftables signalwire-sip-allow.timer
nft list set inet signalwire signalwire_sip4    # must list SignalWire addresses
```

## 4. DNS + TLS (A-7)

Create the three records (03 §DNS). Wait for resolution. On the host:
`/opt/pstn-signalwire/tls/issue.sh [acme email]` (optional; without it the ACME account has no
e-mail); enable `signalwire-tls-reload.timer`.
Check: `openssl s_client -connect sip-signalwire.bestsoftphone.site:7443 -servername sip-signalwire.bestsoftphone.site` shows a Let's Encrypt chain (after step 5).

## 5. Switch (no carrier yet)

Write `/opt/pstn-signalwire/signalwire.env` (0600) from `compose/.env.example`; the FS shared and
TURN secrets equal the Fly secrets. `coturn/render.sh`; `docker compose --env-file ../signalwire.env up -d --build`.
Set on Fly: `SIGNALWIRE_WSS_URL=wss://sip-signalwire.bestsoftphone.site:7443`,
`SIGNALWIRE_SIP_DOMAIN=sip-signalwire.bestsoftphone.site`,
`SIGNALWIRE_TURN_URLS=turn:turn-signalwire.bestsoftphone.site:3478?transport=udp,turns:turn-signalwire.bestsoftphone.site:5349?transport=tcp`,
`SIGNALWIRE_STUN_URLS=stun:turn-signalwire.bestsoftphone.site:3478`,
`SIGNALWIRE_FS_ALLOWED_IPS=<host IPv4>`.
Checks: container healthy; portal Diagnostics → "Observed components" shows `agent`, `profile:signalwire_browser` = Passed.

## 6. CSP + enable (A-8, A-9)

Ship the CSP line; set `SIGNALWIRE_PLATFORM_ENABLED=true`. Open `/signalwire` as OWNER in real
Chromium. Checks: Diagnostics → API Passed, CSP Passed, microphone Passed, **Registration Passed**.

## 7. Echo test (before any PSTN call)

Diagnostics → Run echo test. Pass = you hear yourself; Calls shows an "Echo test" row; the A-leg CDR
arrives (row source "Final (switch record)"). This proves WSS, digest, ICE, DTLS-SRTP, RTP both
ways, the dialplan binding and the CDR pipeline — with no carrier.

## 8. Carrier (A-4, A-5 if needed)

Create the SIP endpoint (Send As = …4041). On the host, `cp freeswitch/conf/gateways/sw_gateway.xml.example freeswitch/conf/gateways/sw_main.xml`,
fill it, `chmod 0640`, `docker compose restart signalwire-freeswitch`. Check: Diagnostics →
`gateway:sw_main` = Passed (sofia `REGED` + `UP`). Owner → Caller IDs → register `+1…4041` with
gateway `sw_main` (the API confirms it against SignalWire, read-only).

## 9. First PSTN call (A-10)

One call, to the number the owner names, from Dial. Record: SIP progress (180/183), answer, audio
both ways, hang-up from each side on separate calls, the CDR row, `sipResponseCode`, codec, and the
SignalWire voice log entry (`GET /api/voice/logs`, read-only; SIP-endpoint calls do not appear in
the LaML `Calls` list). Only then mark G-PSTN VERIFIED in 10-GATES.

2026-12-08 18:58 UTC: the one approved call (to the owner's Twilio 667 line) was declined with SIP
603, unanswered, $0.00. SignalWire did place the PSTN leg from …4041, but the 667 line's Twilio
account is not active and refuses calls. Not repeated; the next attempt needs a reachable
destination the owner names.

## Diagnostics

- `docker exec signalwire-freeswitch fs_cli -p "$PW" -x 'sofia status'` (PW from signalwire.env).
- SIP trace only for a bounded window: `sofia global siptrace on` … `off` (traces include digest
  challenges; never paste them anywhere).
- Undelivered CDRs: volume `pstn-signalwire_signalwire-cdr-undelivered` (agent re-delivers every 2 min).
