# VoIP.ms and Telnyx browser softphones

Two carrier-specific softphones that run on the **existing** FreeSWITCH server, next
to the Twilio console, the SignalWire portal and the FreeSWITCH + BulkVS softphone.
Nothing here replaces or reconfigures any of those.

| Portal      | Carrier | API namespace | Carrier gateway (FreeSWITCH) | Inbound context  |
| ----------- | ------- | ------------- | ---------------------------- | ---------------- |
| `/voipms/*` | VoIP.ms | `/api/voipms` | `voipms_gateway`             | `voipms-carrier` |
| `/telnyx/*` | Telnyx  | `/api/telnyx` | `telnyx_gateway`             | `telnyx-carrier` |

---

## 1. Architecture

```
                    BROWSER (JsSIP, WSS)
                          │  REGISTER + INVITE (carries only an intent id)
                          ▼
                 FreeSWITCH  (host 2.31.210.157)
      internal :7443 ── browser profile (unchanged, shared by all providers)
      voipms_carrier :5062 ── voipms_gateway  ──► VoIP.ms
      telnyx_carrier :5064 ── telnyx_gateway  ──► Telnyx
                          │  ESL (127.0.0.1:8021, password, ACL)
                          ▼
                   fs-agent (container, on the same host)
                          │  HTTPS + HMAC (timestamp, nonce, body hash)
                          ▼
                NestJS API (Fly.io, api.bestsoftphone.site)
                  /api/pstn/dialplan   ◄── mod_xml_curl (dialplan lookups)
                  /api/voipms/*  /api/telnyx/*
                          │
                   Supabase PG · Upstash Redis · R2
```

Two independent communication paths, as the brief requires:

- **Browser ⇄ FreeSWITCH** — SIP over secure WebSocket, DTLS-SRTP, ICE, TURN.
- **FreeSWITCH ⇄ carrier** — plain SIP/RTP to the carrier's published endpoint over
  a dedicated Sofia profile per carrier.

### Why a second `mod_xml_curl` dialplan binding

`xml_curl.conf.xml` now lists `dialplan_pstn` **before** the existing `dialplan`
binding. FreeSWITCH asks bindings in order and falls through on
`<result status="not found"/>`, so:

- for `voipms-carrier` / `telnyx-carrier` only the new binding answers;
- for `softphone-internal` (browser calls) the new binding **peeks** at the intent
  without consuming it and answers "not found" unless the number belongs to VoIP.ms
  or Telnyx — so a BulkVS call reaches the untouched original binding and its XML is
  byte-identical.

If the API is unreachable, the new binding fails closed: outbound PSTN calls are
refused and inbound calls land in `pstn_carrier_refusal.xml`, which refuses them
with a tone. Nothing is bridged on a static path.

---

## 2. Call flows

### Outbound

1. `POST /api/{provider}/calls/prepare` — the server checks the number's ownership,
   provider, active state, voice capability and outbound switch, applies that
   carrier's destination policy, checks concurrency and daily limits, and mints a
   single-use intent.
2. The browser sends a SIP INVITE to the returned `requestUri` with
   `X-Pstn-Intent: <intentId>`.
3. FreeSWITCH asks `/api/pstn/dialplan`. The API verifies the digest-authenticated
   SIP user, the device, the destination match and the intent's freshness, consumes
   the intent, and returns **one** extension that bridges to that carrier's gateway
   with the number's own E.164 as caller ID.
4. `fs-agent` reports `CHANNEL_*` events; the shared ledger applies them through the
   monotonic state machine and emits `voipms.call.updated` / `telnyx.call.updated`.

There is **no** server-side originate endpoint: one would be an unrestricted
call-control surface reachable with a stolen JWT. A stolen JWT can prepare an intent,
but FreeSWITCH still refuses the call unless a digest-authenticated device presents
that exact intent for that exact destination.

### Inbound

1. The carrier INVITEs the matching Sofia profile.
2. The API's dialplan binding looks the DID up by `(E.164, provider)`. Unknown DID,
   inactive number, inbound disabled, or no owner ⇒ refusal (the static dialplan).
3. The call row is created **before** the ring, then every live device of the owner is
   rung in parallel. FreeSWITCH's own `bridge` semantics give first-answer-wins and
   cancel the losers.

---

## 3. Isolation properties

| Property                                    | Enforced by                                                       |
| ------------------------------------------- | ----------------------------------------------------------------- |
| A VoIP.ms page cannot read a Telnyx number  | every query filters `provider`; `PstnNumbersService.require`      |
| A VoIP.ms page cannot hang up a Telnyx call | `PstnCallsService.requireCall` filters `provider` + `userId`      |
| A VoIP.ms intent cannot be minted on Telnyx | `prepare(..., { provider })` checks the number's provider         |
| A call cannot egress the wrong gateway      | the gateway is derived from the number's provider in the API only |
| Arbitrary caller ID                         | caller ID is always the selected number's own E.164               |
| Arbitrary SIP URI origination               | the dialplan pattern is anchored to the authorized destination    |

---

## 4. Configuration

### API (Fly secrets)

| Name                                          | Required        | Effect when missing                   |
| --------------------------------------------- | --------------- | ------------------------------------- |
| `VOIP_MS_API_USERNAME`                        | for VoIP.ms API | health `not_configured`, sync skipped |
| `VOIP_MS_API_PASSWORD`                        | for VoIP.ms API | as above                              |
| `VOIP_MS_WEBHOOK_SECRET`                      | for inbound SMS | every callback refused                |
| `TELNYX_API_KEY`                              | for Telnyx API  | health `not_configured`, sync skipped |
| `TELNYX_PUBLIC_KEY`                           | for webhooks    | every webhook refused (fail closed)   |
| `TELNYX_CONNECTION_ID`                        | for diagnostics | SIP connection check reports unknown  |
| `TELNYX_OUTBOUND_VOICE_PROFILE_ID`            | for diagnostics | falls back to the connection's value  |
| `PSTN_VOIPMS_ENABLED` / `PSTN_TELNYX_ENABLED` | no              | both default `true`                   |

The existing `SOFTPHONE_*`, `FREESWITCH_*` and `COTURN_SHARED_SECRET` variables are
reused unchanged.

### FreeSWITCH host (`/opt/softphone/infra/compose/.env`)

```
VOIPMS_SIP_USERNAME=544413_alkheder
VOIPMS_SIP_PASSWORD=<the subaccount password>
VOIPMS_SIP_POP=<the POP hostname the DIDs are on>
VOIPMS_IP_1=208.100.60.0/24        # VoIP.ms POP range
TELNYX_SIP_USERNAME=pstnfs01
TELNYX_SIP_PASSWORD=<set on the credential connection>
TELNYX_SIP_PROXY=sip.telnyx.com
TELNYX_IP_1=192.76.120.10/32       # sip.telnyx.com
```

The entrypoint renders these into `vars_generated.xml`. **Credentials are validated**
to `[A-Za-z0-9._:@/+=,-]` before they reach an XML attribute, so a password
containing a quote or a `$` fails the start rather than injecting into the config.
Unset credentials render `register=false` (no retry storm); unset ACL entries render
TEST-NET-1 (deny all).

### Firewall

`nft` now accepts `udp/tcp 5062` and `5064`, persisted in `/etc/nftables.conf`.
FreeSWITCH's per-profile ACL is what actually admits a carrier packet.

---

## 5. What is verified, and what is not

See `docs/pstn/02-STATUS.md` for the current, honest state — including the two
provider-side blockers that stop real PSTN calls (a VoIP.ms API IP allowlist entry and
the absence of Telnyx phone numbers).

---

## 6. Rollback

**FreeSWITCH** (no data loss, no existing provider touched):

```bash
cd /opt/softphone/infra/compose
tar xzf /root/pstn-providers-backup-<ts>/softphone-config.tar.gz -C /opt/softphone
cp /root/pstn-providers-backup-<ts>/compose.env .env
cp /root/pstn-providers-backup-<ts>/docker-compose.yml .
docker compose up -d --force-recreate freeswitch fs-agent
nft delete rule inet softphone input udp dport 5062   # and 5064, tcp equivalents
```

**API/web**: revert the merge commit and let CI redeploy; the migration is additive
and can stay in place (`VOIPMS`/`TELNYX` enum members and nullable columns are inert
once the code is gone).

**Emergency stop without a deploy**: set `PSTN_VOIPMS_ENABLED=false` or
`PSTN_TELNYX_ENABLED=false` and restart the API. Every billable action on that
carrier is refused; the other carriers are unaffected.
