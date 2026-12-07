# Security report

Scope: the FreeSWITCH + BulkVS platform added at `/softphone/*`. The existing Twilio
platform's controls are unchanged and are documented in `twilio-infra.txt` §16.

---

## 1. Threat model

The assets, in order of what an attacker would want:

| Asset                                | Why it matters                  | Worst outcome                        |
| ------------------------------------ | ------------------------------- | ------------------------------------ |
| An active SIP credential             | Can place calls that cost money | Toll fraud                           |
| The carrier trunk (IP-authenticated) | Can place _unlimited_ calls     | Unbounded fraud                      |
| TURN capacity                        | A bandwidth relay               | Bandwidth theft / abuse relay        |
| Event Socket access                  | Full call control               | Total compromise of the media server |
| Call recordings                      | Other parties' voices           | Privacy breach, legal exposure       |
| The bridge secret                    | Can forge CDRs and call state   | Billing and audit corruption         |

Threats considered, each with the control that addresses it:

| #   | Threat                                      | Control                                                                                                                                                                                                                                                                                     |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | SIP brute force against a device credential | 256-bit random passwords, 12 h TTL, per-device isolation, per-IP throttling on minting, fail2ban on the host. There is no user-chosen password to guess.                                                                                                                                    |
| T2  | Toll fraud via a stolen credential          | Three independent layers: destination policy in the API, an anchored NANPA-only dialplan, and the carrier account. Plus concurrent-call and daily-minute caps, and a hard duration ceiling.                                                                                                 |
| T3  | Premium-rate dialling                       | `900`/`976` refused before the NANPA pattern, in both the policy and the dialplan.                                                                                                                                                                                                          |
| T4  | International route abuse                   | No international path exists. The dialplan has **no** `^(\d+)$`.                                                                                                                                                                                                                            |
| T5  | Caller-ID spoofing                          | The caller ID is never client-supplied: it is the owning DID's E.164, taken from the server-minted intent. A missing value hangs up 503 rather than dialling.                                                                                                                               |
| T6  | SIP header injection                        | The browser cannot set arbitrary SIP headers that reach the dialplan: the intent id, device id and caller id are the only `X-Softphone-*` values read, and the caller id is cross-checked against the DID. The dialplan interpolates them into `set` actions, never into a `bridge` string. |
| T7  | Open relay abuse                            | `accept-blind-reg=false`, `accept-blind-auth=false`, `auth-calls=true` on the internal profile. There is no unauthenticated registration path.                                                                                                                                              |
| T8  | Unauthorized call origination               | Every outbound call needs a server-minted, single-use, device-bound intent. The carrier profile is `auth-calls=false` **but** `apply-inbound-acl=trusted-carriers`, so it is reachable only from the carrier.                                                                               |
| T9  | Stolen browser credential                   | 12 h TTL enforced by both the API and the directory lookup; one credential per device; rotation on reconnect; revocable per device; the credential can reach **no** dialplan context directly (no `user-context` in the directory entry).                                                   |
| T10 | Credential reuse between devices            | Impossible by construction: every mint creates a new random username. A test asserts 2 000 mints never repeat.                                                                                                                                                                              |
| T11 | TURN abuse                                  | `use-auth-secret` short-lived HMAC credentials; per-user and total allocation quotas; `max-bps` and `bps-capacity`; private-range and multicast peers denied; no CLI.                                                                                                                       |
| T12 | Event Socket exposure                       | Binds `127.0.0.1`, no firewall rule, no API path to it. The API has no ESL client at all; only the bridge does, and it validates every command against an allowlist with no `fs_cli` passthrough.                                                                                           |
| T13 | Unauthorized recording playback             | JWT + an ownership predicate on every request; `Cache-Control: private, no-store`; no signed public URL exists, so a leaked URL is not a leaked recording.                                                                                                                                  |
| T14 | Webhook replay                              | The bridge is not a webhook. Its requests carry a timestamp (5-minute window), a single-use nonce, and an HMAC over the body hash. A replayed nonce is refused.                                                                                                                             |
| T15 | CDR forgery                                 | Only the bridge can post events; HMAC + body-hash means a captured request cannot be altered. The board is append-only with a unique dedupe key.                                                                                                                                            |
| T16 | Duplicate call-control commands             | Command claiming is an `updateMany` guarded on status, so two pollers cannot both execute; every command is idempotent at the FreeSWITCH level (`uuid_kill` on an already-dead UUID is a no-op).                                                                                            |
| T17 | API rate-limit bypass                       | `@Throttle` per route in addition to the global short/medium limits; credentials minting is limited to 10/min and 40/15min.                                                                                                                                                                 |
| T18 | Call-ID enumeration                         | The API's call id is a UUID and every read is scoped by `userId`. The FreeSWITCH `Unique-ID` is never used as an authorization token.                                                                                                                                                       |
| T19 | Directory-lookup abuse                      | `SoftphoneDirectoryGuard`: a timing-safe shared-secret compare, an HTTPS-only endpoint, a deployment-side source restriction, and a fail-closed empty `<section/>` on any error.                                                                                                            |
| T20 | Database over-permission                    | The softphone tables are additive and referenced only by the softphone module. No Twilio table gained a column or relation.                                                                                                                                                                 |

---

## 2. Authentication and authorization

```
Browser ──JWT──────────────► /api/softphone/*        JwtAuthGuard + SoftphoneAccessGuard
Browser ──SIP digest───────► FreeSWITCH :7443        per-device short-lived credential
FreeSWITCH ──HTTP basic────► /api/softphone/directory SoftphoneDirectoryGuard
fs-agent ──HMAC────────────► /api/softphone/bridge/*  SoftphoneBridgeGuard
Browser ──HMAC─────────────► Coturn :3478             short-lived TURN credential
```

Four mechanisms, each matched to what the caller can actually do:

- **JWT** — the only mechanism available to a browser, and the existing one. Reused, not
  reinvented.
- **SIP digest** — the only mechanism a SIP stack supports. The credential is per-device,
  short-lived, and useless outside this realm.
- **HTTP basic** — the only mechanism `mod_xml_curl` supports. This is the one case where a
  static secret is unavoidable, and it is why the endpoint also requires a deployment-side
  source restriction and fails closed.
- **HMAC** — used where we control both ends, and the only one that gives replay protection.

### Portal access is a capability, not an experience

`User.softphoneAccess` (new column, default `false`) is checked by
`SoftphoneAccessGuard` on every `/api/softphone/*` route. It is deliberately **not** derived
from `User.experience`, because:

- `experience` selects a _UI_, and the server-side `VoiceExperienceGuard` already gates on it;
- a voice-app account and a console account can both legitimately need the portal;
- overloading it would mean the Twilio redirect logic silently granting or denying provider
  access — exactly what requirement §C forbids.

The client-side `RequireAuth` change adds a `/softphone` exception _before_ the two
`experience` redirects, so neither redirect fires for the portal. A test covers all four
behaviours. **The client exception grants nothing**: it only decides where to render. The
server decides whether anything works.

---

## 3. SIP security

| Control                                   | Implementation                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| No public registration service beyond WSS | 7443 is the only browser signalling port; `ws-binding` is absent; 5060 is carrier-ACL-only                                  |
| No unsecured WS in production             | `SOFTPHONE_WSS_URL` must start with `wss://`, enforced at boot with a logged error                                          |
| Trusted TLS only                          | a CA-signed certificate for the FQDN; the repo contains no self-signed fallback, and the dev generator says so in a banner  |
| No vanilla extensions                     | the directory is API-served, `default_password` is absent, and no `1000-1019` user exists                                   |
| Per-profile separation                    | `internal` (browsers, digest) vs `external` (carrier, IP) — different contexts, different ACLs                              |
| DTLS-SRTP                                 | automatic on `a=fingerprint`; `rtp-secure-media` deliberately **not** set, because it selects SDES and would break browsers |
| DTLS verification                         | requires FreeSWITCH ≥ 1.11.2; the image pins 1.11.4 specifically for this                                                   |
| Session timers                            | 1800 s, so a vanished browser releases the PSTN leg                                                                         |
| Rate limiting                             | Nest throttler per route; fail2ban on SSH; per-device credential TTL                                                        |

### The one unavoidable asymmetry

The browser must hold a working SIP password to register, so the credential cannot be
eliminated — only bounded. Three bounds: **short TTL** (12 h), **per device** (no shared
credential), and **narrow capability** (no dialplan context, no voicemail password, no
toll-allow, no dial-string lookup). The residual risk is that a stolen browser profile can
place calls **through this platform's policy** for up to 12 hours, subject to the
concurrent-call and daily-minute caps. That risk is stated in the readiness report rather
than claimed away.

---

## 4. TURN security

Not an open relay. Six controls, all required:

1. `use-auth-secret` — no static credential exists to leak;
2. short TTL on the HMAC credential (default 1 h);
3. `user-quota=6`, `total-quota=200`;
4. `max-bps` / `bps-capacity`;
5. private ranges, loopback and multicast denied as peers — without this the relay is an
   SSRF primitive against the host and its neighbours;
6. `no-cli`, `no-tcp-relay` (TURN-over-TCP carriage is still served on 3478/5349).

---

## 5. Secrets

| Secret                       | Where it lives                                                                  | Rotation                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `SOFTPHONE_BRIDGE_SECRET`    | Fly secrets + `/etc/fs-agent.env` (0640 root:fs-agent)                          | Rotate both; the bridge signs with it, so a mismatch makes every event 401 — visible in the API log immediately |
| `FREESWITCH_XML_CURL_SECRET` | Fly secrets + FreeSWITCH's `_generated.xml` (0640)                              | Rotation requires `reloadxml`; existing registrations survive their TTL                                         |
| `FREESWITCH_ESL_PASSWORD`    | Fly secrets (for diagnostics shape) + `/etc/fs-agent.env` + event_socket config | Requires a FreeSWITCH restart; drops nothing that matters (the bridge reconnects)                               |
| `COTURN_SHARED_SECRET`       | Fly secrets + `/etc/turnserver.conf`                                            | Only affects credentials not yet issued                                                                         |
| Per-device SIP passwords     | **nowhere** — returned once, then only the A1 hash                              | Automatic: every mint rotates                                                                                   |
| R2 keys                      | Fly secrets + `/etc/fs-agent.env`                                               | Bucket-scoped, per the existing repo convention                                                                 |

**Every one of these is documented as a _name_ only.** `SoftphoneConfig.describeConfig()`
returns presence and shape (`present, 64 chars (>= 32)`), never a value, a prefix or a
length of a real secret. A test-free invariant, but the diagnostics page is the only thing
that serialises configuration and it has been written to that rule.

### Verified: nothing secret is logged

The bridge logs four things: whether it authenticated, whether the media server is
reachable, how many events it flushed, and errors by _reason_. The API logs `Rejected
FreeSWITCH bridge request: <reason>` with the reason enumerated (`bad-signature`,
`expired`, `body-mismatch`, …) and never the signature, the secret or the body.

---

## 6. Firewall

The full matrix is `../../infra/hetzner/firewall/matrix.md`. The security-relevant
summary:

- **8021 is not open.** Not at the hypervisor, not in nftables, not in the API.
- **5060 is not open to the internet.** Only to verified carrier sources, and if that list
  is empty the port is closed.
- **SSH is not open to the internet.** `admin_cidrs` validation rejects `0.0.0.0/0`.
- **No inbound management port.** The bridge dials out; the API never dials in.
- Three layers implement the same intent, because each is one editing mistake from absent.

---

## 7. Audit trail

Every mutation writes an `AuditLog` row through the existing `AuditService`, with actions
namespaced `softphone.`:

- `softphone.outbound_prepared` — with the destination class and whether recording was on;
- `softphone.outbound_rejected` — with the _reason_ (`unsupported_destination_country`, …),
  never the raw input;
- credential mint / revoke / rotate — the username, never the password;
- settings and device changes.

The `SoftphoneCallEvent` table is itself an audit trail: it records what the bridge
asserted, whether it was applied, and — when it was not — why
(`already-terminal`, `answered-call-cannot-fail`, `stale`, `duplicate`). That is what makes
"why is this call in this state?" answerable after the fact.

---

## 8. Residual risks, stated plainly

| #   | Risk                                                                        | Mitigation                                                                               | Residual                                                                                                                         |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| R1  | A stolen browser profile places calls for up to 12 h                        | per-device TTL, concurrent/daily caps, destination policy                                | Accepted; bounded by spend limits, not eliminated                                                                                |
| R2  | The carrier trunk is IP-authenticated, so the egress IP is a credential     | Floating IP, firewall restricts 5060 to carrier sources, dialplan restricts destinations | An attacker who can originate from the server's IP _and_ reach FreeSWITCH has the trunk. The firewall is what stops that         |
| R3  | XML-curl uses a static shared secret, not HMAC                              | HTTPS, timing-safe compare, deployment source restriction, fail-closed                   | A leaked secret allows directory enumeration, not call origination                                                               |
| R4  | RTP cannot be source-restricted today (carrier media addresses unpublished) | narrow port window                                                                       | Open on 16384-16584                                                                                                              |
| R5  | Single media server                                                         | documented SPOF                                                                          | No failover until a second region exists                                                                                         |
| R6  | Emergency calling is unavailable                                            | refused in three layers, notice in the UI                                                | A user who ignores the notice cannot call for help. This is the platform's most serious limitation and is stated first, not last |
| R7  | The A1 hash is stored, and pass-the-hash works within this realm            | 12 h TTL, per-device, useless elsewhere                                                  | A database read yields working credentials until expiry                                                                          |
