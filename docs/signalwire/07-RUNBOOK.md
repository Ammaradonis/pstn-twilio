# 07 — Bring-up runbook

Run only the steps whose approval (06-APPROVALS) has been given, in this order. Each step ends
with a check that must pass before the next. **Never** run anything here against the BulkVS host
(2.31.210.157) or with `~/.ssh/hetzner_key`.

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
fly deploy --config deploy/signalwire/fly.toml --dockerfile deploy/signalwire/api.Dockerfile --remote-only
```

Keep `$FS_SECRET` and `$TURN_SECRET` for step 5 (`fly secrets` never shows them again; generate them on
the operator machine, write them to the host's `signalwire.env` and to Fly in one session).

`SIGNALWIRE_PLATFORM_ENABLED` stays `"false"` (fly.toml). Checks:
`curl https://pstn-signalwire-api.fly.dev/api/signalwire/health` → `{"status":"ok","provider":"SIGNALWIRE","enabled":false,"database":"ok"}`;
`fly status --app pstn-twilio-api` unchanged (same machine versions as before).

## 3. Host (A-3)

`cd infra/signalwire/terraform && terraform init && terraform plan -var admin_cidrs='["<your /32>"]' -var ssh_public_key="$(cat ~/.ssh/signalwire_key.pub)"` → review → `terraform apply`.
Then copy `infra/signalwire/` to `/opt/pstn-signalwire/` on the new host, render
`firewall/nftables.conf` (replace `ADMIN_CIDRS`), `nft -f`, persist it.

## 4. DNS + TLS (A-7)

Create the three records (03 §DNS). Wait for resolution. On the host:
`/opt/pstn-signalwire/tls/issue.sh <acme email>`; enable `signalwire-tls-reload.timer`.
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
SignalWire voice log entry. Only then mark G-PSTN VERIFIED in 10-GATES.

## Diagnostics

- `docker exec signalwire-freeswitch fs_cli -p "$PW" -x 'sofia status'` (PW from signalwire.env).
- SIP trace only for a bounded window: `sofia global siptrace on` … `off` (traces include digest
  challenges; never paste them anywhere).
- Undelivered CDRs: volume `pstn-signalwire_signalwire-cdr-undelivered` (agent re-delivers every 2 min).
