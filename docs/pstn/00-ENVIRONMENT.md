# Environment for the VoIP.ms + Telnyx portals

Two groups, deliberately separate. The API never learns a carrier SIP password, and
FreeSWITCH never learns a carrier API key.

## 1. API (Fly secrets on `pstn-twilio-api`)

```bash
# Verified live: these two are currently MISSING in production, which is why
# /api/health/voipms and /api/health/telnyx report `not_configured`.
flyctl secrets set \
  VOIP_MS_API_USERNAME='<the VoIP.ms account email>' \
  TELNYX_API_KEY='<the Telnyx v2 API key>' \
  -a pstn-twilio-api

# Already present in the operator environment; confirm rather than re-set:
#   VOIP_MS_API_PASSWORD, FREESWITCH_ESL_PASSWORD, FREESWITCH_XML_CURL_SECRET,
#   SOFTPHONE_ENABLED, SOFTPHONE_WSS_URL, SOFTPHONE_SIP_DOMAIN,
#   SOFTPHONE_BRIDGE_SECRET, COTURN_SHARED_SECRET
flyctl secrets list -a pstn-twilio-api

# Webhook verification (needed before inbound SMS is accepted):
flyctl secrets set \
  TELNYX_PUBLIC_KEY='<Ed25519 public key from the Telnyx portal>' \
  VOIP_MS_WEBHOOK_SECRET="$(openssl rand -hex 24)" \
  -a pstn-twilio-api

# Optional diagnostics hints:
flyctl secrets set \
  TELNYX_CONNECTION_ID=3109936299235083603 \
  TELNYX_OUTBOUND_VOICE_PROFILE_ID=3109936319736841559 \
  -a pstn-twilio-api
```

`VOIP_MS_API_PASSWORD` must be the API password from **Main Menu → SOAP and REST/JSON
API**, not the portal login password. The API username is the account **email**.

## 2. FreeSWITCH host (`/opt/softphone/infra/compose/.env`)

These are the carrier **SIP** credentials. They are rendered into
`vars_generated.xml` by `infra/freeswitch/scripts/entrypoint.sh`, which validates them
against `^[A-Za-z0-9._:@/+=,-]{1,128}$` before they reach an XML attribute.

```bash
# Telnyx — the credential connection's SIP pair (set via the Telnyx API, already live)
TELNYX_SIP_USERNAME=pstnfs01
TELNYX_SIP_PASSWORD=<set on connection 3109936299235083603>
TELNYX_SIP_PROXY=sip.telnyx.com
TELNYX_IP_1=192.76.120.10/32

# VoIP.ms — the subaccount and the POP its DIDs live on (NOT yet supplied)
VOIPMS_SIP_USERNAME=544413_alkheder
VOIPMS_SIP_PASSWORD=<the subaccount password>
VOIPMS_SIP_POP=<e.g. atlanta.voip.ms>
VOIPMS_IP_1=208.100.60.0/24
```

Apply with:

```bash
cd /opt/softphone/infra/compose
docker compose up -d --force-recreate freeswitch
sleep 20
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status gateway voipms_gateway"' | grep -E 'State|Status'
```

`REGED` is the expected state for both carriers. `NOREG` means the credentials are
absent (the entrypoint renders `register=false`), so FreeSWITCH does not retry a trunk
it cannot authenticate.

## 3. Firewall

`udp/tcp 5062` (VoIP.ms) and `5064` (Telnyx) are open and persisted in
`/etc/nftables.conf`. FreeSWITCH's per-profile ACL is what admits a carrier packet;
the ports being open is not by itself a trust decision.

## 4. Callback URLs to configure in the portals

| Provider | URL                                                                                     |
| -------- | --------------------------------------------------------------------------------------- |
| Telnyx   | `https://api.bestsoftphone.site/webhooks/telnyx/message`                                |
| VoIP.ms  | `https://api.bestsoftphone.site/webhooks/voipms/message?token=<VOIP_MS_WEBHOOK_SECRET>` |

Both answer `401` when the signature/secret does not verify, and `200` on a duplicate
delivery (idempotent by the provider's own id).

---

## 5. Where the carrier portals' API actually runs

`pstn-twilio-api` (behind `api.bestsoftphone.site`) lives in a Fly organisation the
operator's Fly account cannot see: `LATEST_FLY_API_TOKEN` is a deploy token scoped to
`goftheweek`, whose only app is `pstn-signalwire-api`. Its secrets therefore cannot be
managed from here, which is why the carrier keys never arrived.

Instead of repointing `api.bestsoftphone.site` (which would put Twilio, SignalWire and
BulkVS at risk), the two carrier portals get their own deployment:

| | |
| --- | --- |
| Fly app | `pstn-providers-api` (`goftheweek`, `iad`, 1 machine) |
| Config | `deploy/pstn-providers.toml` |
| Hostname | `https://pstn-api.bestsoftphone.site` (Fly Let's Encrypt cert, Cloudflare CNAME, DNS-only) |
| Serves | `/api/voipms/*`, `/api/telnyx/*`, `/webhooks/{voipms,telnyx}/*` |
| Web client | `apps/web/src/pstn/lib/pstn-api.ts`, origin `VITE_PSTN_API_BASE_URL` |
| Secrets imported | 44, least privilege — see the commit message of `787cd63` |

Both processes share one Postgres schema and one Redis, so the call ledger, the
credential table and the bridge's event stream are common. The FreeSWITCH
`mod_xml_curl` bindings still point at `api.bestsoftphone.site`, which continues to
serve the directory and dialplan — that path needs no carrier key.

Deploy/rollback:

```bash
flyctl deploy . -c deploy/pstn-providers.toml --dockerfile deploy/api.Dockerfile --remote-only
flyctl apps destroy pstn-providers-api      # rollback; also remove the CNAME
```

## 6. VoIP.ms API allow-list — the one remaining manual step

VoIP.ms refuses API calls from an address it does not know, and the allow-list is
portal-only (there is no API to change it). The deployment currently asks for:

```
152.233.97.155
```

Add it at **Main Menu → SOAP and REST/JSON API**, then press *Sync numbers*. The
diagnostics page prints whatever address it is being refused from, so this is
self-service after any change.

**Note on stability:** that address is Fly's shared egress and can change, which would
silently break the API again. For a durable fix, allocate a dedicated egress IP for
`pstn-providers-api` (or relay VoIP.ms calls through the FreeSWITCH host, whose address
is static at `2.31.210.157`), and allow-list that instead.

Telnyx needs no allow-list and authenticates from this deployment today.