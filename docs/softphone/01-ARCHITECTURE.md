# Phase 2 — Architecture Decisions

Each decision is numbered, dated 2026-12-06, and states its consequence. Facts about
providers carry a provenance tag: **[V]** = verified against current official documentation,
**[U]** = unverified assumption that must be checked before spending money.

Provenance sources:
`docs/softphone/reference/bulkvs-reference.md`,
`docs/softphone/reference/freeswitch-webrtc-reference.md`,
`docs/softphone/reference/hetzner-sizing.md`.

---

## AD-1 — Provider topology: two independent branches, one shared control plane

```
                    ┌──────────────────────────────────────────────────┐
   BROWSER          │  /softphone/*   React + JsSIP  (NEW)             │
     │              │  /voice/*       React + Twilio SDK  (UNCHANGED)  │
     │              └──────────────────────────────────────────────────┘
     │                    │ HTTPS /api/softphone/*        │ HTTPS /api/*  + Twilio webhooks
     │                    │ WSS   /socket.io (existing)   │ WSS /socket.io
     │                    ▼                               ▼
     │        ┌──────────────────────────┐     ┌───────────────────────────┐
     │        │ NestJS API (Fly.io)      │     │ Twilio (cloud)            │
     │        │  softphone/  (NEW)       │     │  Voice SDK edge           │
     │        │  telephony/  (NEW)       │     └───────────────────────────┘
     │        │  twilio/ voice/ … (as is)│
     │        └──────────┬───────────────┘
     │                   │  outbound HTTPS + HMAC (control plane)
     │                   ▼
     │        ┌──────────────────────────┐
     │        │ fs-agent (Hetzner)       │  loopback ESL ── FreeSWITCH
     │        │  ESL ──> API events      │
     │        │  API ──> ESL commands    │
     │        └──────────────────────────┘
     │                   │
     ├───── WSS SIP ─────┤   FreeSWITCH 1.11.4  (Hetzner nbg1)  :7443 wss  ── SIP:5060 ──> BulkVS ──> PSTN
     └───── TURN ────────┤   Coturn          :3478 / :5349 / :443
                         └── Supabase PG · Upstash Redis · Cloudflare R2
```

**Decision.** The new platform shares _infrastructure_ (NestJS process, Postgres, Redis, R2,
Socket.IO, auth, audit) and shares _nothing_ in the telephony runtime. It has its own
provider adapter layer, its own data model, its own browser runtime, its own routes, and its
own error vocabulary.

**Consequences.**

1. The Twilio code path is untouched, so a FreeSWITCH outage cannot affect Twilio calling.
2. A FreeSWITCH outage _does_ affect the API process if the API blocks on it — so every
   FreeSWITCH call from the API is time-bounded and failure-tolerant, and no request the
   Twilio side depends on touches the softphone modules. Verified by inspection: nothing in
   `twilio/`, `voice/`, `voice-app/` or `webhooks/` imports from `softphone/` or
   `telephony/`.
3. `apps/api` gains a new boot-time dependency surface (two new env groups). Both degrade to
   "softphone disabled" when unset, so `AppModule` still boots in CI with no softphone env
   at all — which is what the stub-env CI job requires.

---

## AD-2 — Provider adapter design

`apps/api/src/telephony/providers/telephony-provider.interface.ts` defines the seam:

```ts
export type TelephonyProviderId = 'FREESWITCH' | 'BULKVS' | 'SIGNALWIRE';

interface TelephonyProvider {
  readonly id: TelephonyProviderId;
  readonly capabilities: ProviderCapabilities; // destinations, codecs, e911, recording, stir
  isConfigured(): boolean;
  health(): Promise<ProviderHealth>;
  normalizeDestination(raw: string): DestinationCheck;
  validateCallerId(e164: string): Promise<CallerIdCheck>;
}
```

Three files implement it:

- `freeswitch/freeswitch.service.ts` — the _media/call-control_ provider. This is the one on
  the live path.
- `bulkvs/bulkvs.service.ts` — the _carrier_ provider. SIP trunk facts (codecs, NANPA-only
  coverage, caller-ID formats) plus the account REST API (CDRs, DID inventory) used for
  reconciliation. **Not** on the browser's path.
- `signalwire/signalwire.provider.ts` — an **explicitly unimplemented** adapter that
  declares itself `isConfigured() === false` and whose every method throws
  `NotImplementedException`. It exists so the operator's existing `SIGNALWIRE_*` variables
  have a documented home and a future slot, and so the interface is proven to be
  multi-provider. It is unreachable at runtime: the registry only ever resolves
  `FREESWITCH`, and a test asserts that.

**Why the carrier and the media server are separate adapters.** BulkVS is _only_ a SIP trunk.
It has no notion of a browser, a device, or a call intent. FreeSWITCH owns registration,
media, DTLS-SRTP, ICE, recording and the dialplan. Collapsing them into one "provider" would
hide the fact that a BulkVS outage and a FreeSWITCH outage have completely different
diagnostics and blast radii.

---

## AD-3 — Carrier choice and destination policy

**Decision.** BulkVS is the carrier for **NANP (US/Canada) termination only**.

| Fact                                      | Value                                                                               | Provenance |
| ----------------------------------------- | ----------------------------------------------------------------------------------- | ---------- |
| Coverage                                  | US + Canada, NANP `1+` dialling plan                                                | [V]        |
| International termination                 | Not documented as available; no rate card published                                 | [V]        |
| Premium-rate policy                       | Not documented                                                                      | [V]        |
| Codecs                                    | G.711u (PCMU), G.729a, T.38 passthrough                                             | [V]        |
| G.711a (PCMA), Opus                       | **Not documented** — do not assume                                                  | [V]        |
| DTMF                                      | RFC 2833 + in-band (G.711u)                                                         | [V]        |
| SIP transport to carrier                  | **UDP or TCP:5060. No TLS/5061 documented.**                                        | [V]        |
| Outbound signalling target                | `sip.bulkvs.com` (SRV `_sip._udp` / `_sip._tcp` exist; `_sips._tcp` does not)       | [V]        |
| Authentication                            | Per trunk group: **IP allowlist** _or_ **SIP REGISTER** (trunk name = SIP username) | [V]        |
| Caller ID accepted formats                | 10-digit, 11-digit, or E.164. Number must be on the account.                        | [V]        |
| Billing increment                         | **Not published.** Must be measured from CDRs.                                      | [V]        |
| E911                                      | Per-DID, `POST /e911Record`, $0.49/number/month; test destination `922`             | [V]        |
| STIR/SHAKEN                               | Hosted STI-AS at `https://stir.bulkvs.com/stir/v1/signing`                          | [V]        |
| Attestation granted to a self-signed call | **Not documented**                                                                  | [V]        |

**Decision: IP-based trunk authentication, not registration.** Rationale: a registration
trunk must re-REGISTER every ≤25 s [V] and receives inbound calls _only_ at the last
registered address — a single missed re-REGISTER silently blackholes inbound calls. An IP
trunk has no such timer. The cost is that the Hetzner egress IP becomes a deployment
dependency, which AD-8 handles with a Floating IP.

**Consequence — the one policy that cannot be softened:** this platform is
**NANP-only for PSTN termination**, enforced in three independent places:

1. `softphone-dial-policy.ts` — normalisation + explicit country allowlist, unit-tested.
2. The FreeSWITCH dialplan — the same regex, so a compromised API cannot widen it.
3. BulkVS account configuration — an operator task, documented, not code.

There is **no international dialling path**. An Austrian number is rejected with a specific,
readable reason (`unsupported_destination_country`), never silently rewritten. This matters
because the operator is physically in Austria and might reasonably expect to dial
`+43…` — the UI says so explicitly, in the dialer itself, not only in the docs.

---

## AD-4 — Emergency calling policy

**Decision.** Emergency calling is **not offered**, and the platform refuses to create the
appearance of offering it.

Reasoning, from the verified carrier facts:

1. BulkVS E911 is a **US/Canada** service, provisioned per DID, with a registered
   _dispatchable location_ [V]. Registering a US address for a user in Vienna would be a
   false statement to an emergency dispatch system.
2. Austria's emergency services are reached via `112`/`122`/`133`/`144`. BulkVS does not
   terminate to Austria [V]. There is no compliant path.
3. FreeSWITCH itself cannot provide location. A softphone in a browser cannot provide a
   dispatchable location that a PSAP would accept.

**Implementation, which is deliberately three-layered:**

- `softphone-dial-policy.ts` classifies `911`, `933`, `922`, `112`, `110`, `122`, `133`,
  `144`, `999`, `000`, `111`, and `+<country>112` as `EMERGENCY` **before** any other
  rule, and returns `{ allowed: false, reason: 'emergency_not_supported' }`.
- The FreeSWITCH dialplan has an **unconditional, first-match** extension that answers the
  call, plays a spoken notice, and hangs up. It does not bridge. This is the belt: even a
  direct INVITE from a stolen browser credential cannot reach the carrier with an emergency
  number.
- The portal's dialer shows the limitation persistently (not a dismissible toast), and the
  settings page repeats it.

**Explicitly not done:** no "922 test call" button. A test-call feature is how a real
911 call gets placed by accident; the operator performs carrier verification manually, from
the runbook, with BulkVS's own documented procedure.

**Residual risk, stated:** a user who expects this softphone to reach emergency services and
cannot is the worst failure mode of this platform. The mitigation is honesty in the UI plus
the hard block — not a best-effort route.

---

## AD-5 — Browser SIP transport decision: JsSIP 3.14.0

**Evaluated both candidates** (requirement: current versions, maintenance, browser support,
integration complexity).

|                               | JsSIP 3.14.0                                                              | SIP.js 0.21.2                  |
| ----------------------------- | ------------------------------------------------------------------------- | ------------------------------ |
| Published                     | **2026-01-12**                                                            | 2022-11-07                     |
| Runtime deps                  | `debug`, `events`, `sdp-transform`                                        | none                           |
| TypeScript                    | bundled `.d.ts`                                                           | bundled `.d.ts`                |
| Module format                 | CJS/UMD (`main: lib/JsSIP.js`) — Vite prebundles                          | ESM                            |
| WebRTC                        | `RTCSession` with `mediaHandlerFactory`, native `getUserMedia`            | same                           |
| Registration lifecycle events | `registered`, `unregistered`, `registrationFailed`, `registrationExpired` | `SessionManager` state machine |

**Decision: JsSIP.** Maintenance is the deciding factor: a browser telephony runtime is
exposed to browser behaviour changes, and a library whose last publish predates four Chrome
releases is a dependency risk that outweighs the ESM ergonomics of SIP.js. JsSIP's CJS
format is handled by Vite's dependency prebundling with no configuration.

**Consequences.**

1. `apps/web/src/softphone/lib/sip-transport.ts` wraps JsSIP behind a narrow interface
   (`SoftphoneTransport`) so the runtime store — the part with all the recovery logic — is
   unit-testable with a fake transport and never imports JsSIP in tests.
2. JsSIP's `UA` bundles registration + INVITE handling, so there is exactly one object whose
   lifecycle must be managed, which is what makes "one authoritative state machine" (AD-9)
   achievable.

---

## AD-6 — Event ingest and the call ledger

**Decision.** FreeSWITCH emits events to **loopback ESL only**. `apps/fs-agent` is the
single bridge.

```
FreeSWITCH ──ESL (127.0.0.1:8021, password auth)──> fs-agent ──HTTPS POST──> API
                                                    │
                                                    └── ESL commands from API (originate/hangup/hold/dtmf/transfer)
```

- **No inbound port on FreeSWITCH is reachable from the internet except WSS:7443 and
  carrier SIP:5060 and RTP.** ESL binds `127.0.0.1`. Verified detail: vanilla FreeSWITCH
  defaults `listen-ip` to `::` when the parameter is absent [V] — so the value is set
  explicitly, and a firewall rule denies 8021 regardless.

**Why an agent and not a webhook** (three independent reasons, each sufficient):

1. `mod_json_cdr` / `mod_xml_cdr` ship with `enable-cacert-check=false` [V] — a webhook
   post would be an _unauthenticated_ claim that a call happened. CDR forgery would be
   trivial.
2. Neither module bounds its spool [V]. A dead API URL accumulates one file per leg forever.
3. ESL is a request/response protocol; the API needs to _issue_ commands (hangup, hold,
   originate), not only receive events. A webhook cannot hang up a call.

**Event authenticity.** Every batch the agent posts carries
`X-Softphone-Timestamp` (unix seconds), `X-Softphone-Nonce` (16 random bytes, hex), and
`X-Softphone-Signature` = HMAC-SHA256 over
`<timestamp>.<nonce>.<sha256(body)>` keyed by `SOFTPHONE_BRIDGE_SECRET`. The API rejects:
timestamp skew > 300 s, a nonce seen before (Redis, 10 min), a bad signature (timing-safe
compare), or a body whose SHA-256 does not match. **Consequence: a replayed capture cannot
inject events, and an agent without the secret cannot forge a CDR.**

**Idempotency, two layers, mirroring the Twilio design without copying its keys:**

- Redis: `softphone:event:<dedupeKey>` (TTL 24 h) — accelerator only, written _after_
  success so a failure cannot suppress a legitimate retry.
- Postgres: `SoftphoneCallEvent.dedupeKey` UNIQUE — the durable ledger.

`dedupeKey` is `fs:<eventName>:<Unique-ID>:<Event-Sequence-Number>` for channel events and
`cdr:<Unique-ID>` for CDRs.

**Terminal-state monotonicity.** `SoftphoneCall.status` carries a rank
(`INITIATED 1 · RINGING 2 · ANSWERED 3 · terminal 4`), and a write with a lower rank than the
stored status is dropped and recorded as `ignored_stale` rather than applied. This is the
direct answer to the brief's "an answered call must never become missed because an older
failure event arrives later", and it is unit-tested with a shuffled event stream.

**A-leg / B-leg correlation.** Every channel event carries `Unique-ID`. Bridge events also
carry `Other-Leg-Unique-ID`, and in FreeSWITCH 1.11 `Bridge-A-Unique-ID` /
`Bridge-B-Unique-ID` [V]. The ledger stores `providerCallId` (A-leg), `providerBridgeLegId`
(B-leg), `bridgeAt`, and per-leg hangup causes. **Duration and hangup cause are only ever
taken from the leg that owns them**: the call's `durationSeconds` comes from the answering
leg's `CHANNEL_HANGUP_COMPLETE`; a B-leg's cause explains a _failure_ but never overwrites
an answered call's duration.

---

## AD-7 — Device credentials and SIP authentication

**Decision.** No permanent SIP password anywhere. Each browser device gets its own
short-lived credential pair.

```
POST /api/softphone/devices            → enroll: { deviceId } persisted with name/platform
POST /api/softphone/devices/:id/credentials → mint credential
   username = "sp_" + base32(deviceId)[0..16]          e.g. sp_K3M4N2Q7XJ5B2W4A
   password = 32 random bytes, base64url                (60 chars, 256 bits)
   returns  { username, password, expiresAt, realm, wssUrl, iceServers, ... }
   stores   argon2id(password) + expiresAt + rotatedAt
```

- **TTL 12 h**, hard expiry enforced by FreeSWITCH's directory lookup, not only the API, so a
  credential stops working even if the API is down or the revocation call is lost.
- **Rotation**: minting a new credential for a device revokes the previous one atomically in
  the same transaction. Two live credentials for one device is an error state.
- **Revocation**: `DELETE /devices/:id` revokes the credential, drops its Redis registration
  record, and (via the bridge) issues `sofia profile internal flush_inbound_reg` for that
  user, so a stolen browser profile cannot keep a registration alive.
- **Per-device rate limit** and a **per-user device cap** (default 8). Minting is throttled.
- The credential is returned **once**, in the response body, and is never logged, never
  written to Redis, and never included in an error message.

**How FreeSWITCH learns the password.** Not stored in a file. `mod_xml_curl` is bound to
`POST /api/softphone/freeswitch/directory` on the existing API, so:

- revocation is immediate (no `reloadxml`, no file sync),
- passwords never exist on the FreeSWITCH disk,
- the API is the single source of truth.

The endpoint is **not** JWT-authenticated (FreeSWITCH is not a user). It is authenticated by
(a) an `apply-inbound-acl`-style source allowlist at the network layer and (b) a pre-shared
`FREESWITCH_XML_CURL_SECRET` compared timing-safely, and it is **rate-limited and
failure-closed**: any internal error returns an empty `<section/>` with HTTP 200, which makes
FreeSWITCH reject the registration rather than admit it.

**Failure mode, stated.** If the API is unreachable, no _new_ registration can succeed and
existing registrations die at their expiry. Calls already bridged are unaffected because the
media path never touches the API. That is the correct trade: an unavailable credential
authority must not silently admit stale credentials. Mitigation is operational
(API health is already probed every 30 s by Fly).

**Directory layout consequence.** One FreeSWITCH domain, `softphone.internal`; one user per
device; `<param name="vm-password">` unused; **`<param name="user-context">` is NOT set** —
there is no administrative context reachable from a device credential. The device may only
reach the `softphone-outbound` context, and only via the dialplan. Vanilla FreeSWITCH's
default extensions 1000–1019 / password `1234` [V] are **absent** — the image does not
start from the vanilla config.

---

## AD-8 — NAT, media and addressing

**Decision.** FreeSWITCH advertises its public address; Coturn is browser-side only.

Verified facts that shape this [V]:

- FreeSWITCH is a **full ICE agent in the core** (not mod_verto) and advertises host +
  server-reflexive candidates only — it is **never a relay**.
- FreeSWITCH has **no TURN client**. TURN is used by the _browser_, and FreeSWITCH simply
  sends RTP to whatever relay address appears in the peer's SDP. Enabling a TURN client on
  FreeSWITCH is therefore not just unnecessary, it is not a thing that exists.
- `apply-candidate-acl` unset makes ICE candidates be silently dropped (defaults to
  `wan.auto` plus a log warning) — the classic one-way-audio bug. It is **set explicitly**.
- `ext-rtp-ip` / `ext-sip-ip` with a `stun:` prefix perform **one** lookup at profile load,
  not continuously. So the public IP is supplied as a configuration value, not discovered by
  STUN, because a server whose SDP `c=` line changes under it is worse than one that fails
  to start loudly.

**Configuration.**

```xml
<param name="sip-ip"   value="$${local_ip_v4}"/>     <!-- private/loopback bind -->
<param name="rtp-ip"   value="$${local_ip_v4}"/>
<param name="ext-sip-ip" value="$${public_ip}"/>     <!-- advertised -->
<param name="ext-rtp-ip" value="$${public_ip}"/>
<param name="apply-candidate-acl" value="rfc1918.auto,wan.auto"/>   <!-- both internal and public -->
```

`$${public_ip}` comes from `vars.xml` and is overridden by the container environment at
start (`SOFTPHONE_PUBLIC_IP`), so the same image runs unchanged locally (where it is
`127.0.0.1` or the Docker bridge address) and in production. **No imaginary Hetzner address
is baked in.**

**Two independent address planes, tested independently** (as the brief demands):

1. Browser ↔ FreeSWITCH: ICE, DTLS-SRTP, browser-side TURN. Tested by the browser-side
   state machine against the local FreeSWITCH, with and without a TURN server configured.
2. FreeSWITCH ↔ BulkVS: no ICE. Plain SIP/RTP to the carrier's published addresses, with
   `ext-*` controlling what the carrier is told to send RTP to.

**Coturn placement.** Same host as FreeSWITCH for the initial deployment. AD-12 records the
bandwidth/CPU consequence and the port-443 conflict.

---

## AD-9 — One authoritative browser state machine

`apps/web/src/softphone/hooks/use-softphone-device.tsx` is a module-level store with
subscribers (`useSyncExternalStore`), mirroring the _shape_ of the Twilio runtime and none of
its Twilio-specific logic.

Two orthogonal axes, which the Twilio app conflates and which cause its worst UX bugs:

```ts
type SoftphoneLinkState =
  | 'idle'
  | 'connecting'
  | 'registering'
  | 'registered'
  | 'reconnecting'
  | 'auth-failed'
  | 'network-unavailable'
  | 'media-unavailable'
  | 'manual-reconnect-required'
  | 'disabled';

type SoftphoneCallState =
  | 'none'
  | 'preparing'
  | 'calling'
  | 'ringing'
  | 'connecting'
  | 'answered'
  | 'held'
  | 'reconnecting'
  | 'ending'
  | 'completed'
  | 'failed';
```

**Invariants, each with a test:**

| #   | Invariant                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I1  | The call timer only counts while `callState === 'answered'` and `answeredAt` is set from the SIP 200 OK, never from `calling`.                                           |
| I2  | A link-state change never moves `callState`. Registration failure during an active call leaves `callState === 'answered'` and shows a banner.                            |
| I3  | A WSS disconnect never issues a new INVITE. There is exactly one code path that calls the transport's `invite()`, and it is reachable only from an explicit user action. |
| I4  | Hangup is user-confirmed. `callState` reaches a terminal value only on a SIP `terminated` event or an explicit local give-up, never on a timer.                          |
| I5  | Exactly one ringback source. One module, one `AudioContext`, `start()` is idempotent, `stop()` is called on every terminal transition and on `beforeunload`.             |
| I6  | `answered` requires a 2xx. A 183 with SDP sets `ringing` and media `remote` early-media, never `answered`.                                                               |

---

## AD-10 — Database design

**Decision: new provider-scoped tables; no existing table altered.**

```prisma
enum TelephonyProvider { TWILIO FREESWITCH BULKVS }

model SoftphoneSettings     // per User, 1:1
model SoftphoneDevice       // per browser/app; id client-generated
model SoftphoneCredential   // SIP credential lifecycle; many per device, one live
model SoftphoneNumber       // provider-owned DID; capabilities, e911 state, trunk
model SoftphoneCall         // the durable call ledger
model SoftphoneCallLeg      // one row per SIP leg (A/B), for cause + duration truth
model SoftphoneCallEvent    // append-only raw event/CDR ledger; dedupeKey UNIQUE
model SoftphoneCallIntent   // single-use outbound authorization
model SoftphoneRecording    // provider-independent recording metadata
model SoftphoneVoicemail    // message + greeting pointer, heard state
model SoftphoneCdrReconcile // internal vs carrier CDR comparison
```

Uniqueness that carries the design:

| Constraint                                                     | Purpose                                   |
| -------------------------------------------------------------- | ----------------------------------------- |
| `SoftphoneCall @@unique([provider, providerCallId])`           | the brief's composite key; A-leg identity |
| `SoftphoneCallEvent.dedupeKey @unique`                         | durable idempotency                       |
| `SoftphoneRecording @@unique([provider, providerRecordingId])` | no duplicate recording rows               |
| `SoftphoneCredential.username @unique`                         | SIP username collision is impossible      |
| `SoftphoneNumber.phoneNumberE164 @unique`                      | one owner per DID per provider            |
| `SoftphoneCallIntent @@index([deviceId, expiresAt])`           | consumption lookup                        |

**Migration discipline.** One additive migration, generated as SQL by
`prisma migrate diff` and reviewed by hand. It creates only `CREATE TYPE` and
`CREATE TABLE`/`CREATE INDEX`. No `ALTER TABLE` on an existing table except the single
`ADD COLUMN users.softphone_access BOOLEAN NOT NULL DEFAULT false`, which is a
metadata-only operation in Postgres 11+ and takes no table lock for existing rows.

**Redis namespaces**, all under `softphone:`, verified disjoint from the existing prefixes
(`webhook:`, `voice:`, `voiceapp:`, `twilio:`, `recordings:`):

```
softphone:device:<deviceId>
softphone:registration:<sipUsername>
softphone:call:<callId>
softphone:event:<dedupeKey>
softphone:event-nonce:<nonce>
softphone:intent:<intentId>
softphone:turn:<deviceId>
softphone:answer:<callId>
softphone:ring:<callId>
softphone:diag:<check>
```

---

## AD-11 — Realtime contract

Additive, namespaced, and never reusing a Twilio event name:

```
server → client
  softphone.device.status       { deviceId, linkState, sipUsername, at }
  softphone.call.inbound        { provider, callId, providerCallId, from, to, at }
  softphone.call.updated        { provider, callId, providerCallId, direction, status,
                                  answeringDeviceId?, answeredAt?, endedAt?, reason? }
  softphone.call.ended          { provider, callId, status, durationSeconds }
  softphone.sync                { kinds: ['calls'|'recordings'|'voicemail'|'settings'|'numbers'] }
client → server
  softphone.device.hello        { deviceId, sipUsername }
```

**Every new event carries `provider: 'FREESWITCH'`.** That is the field the brief asks for
and it is what makes a future cross-provider listener possible without breaking the Twilio
names.

**Inbound-call multi-device semantics** (AD-13) require one event the Twilio design does not
have: `softphone.call.updated` with `answeredByDeviceId`. Delivery is to the user's existing
`user:<id>` Socket.IO room via the existing `RealtimeGateway.emitToUser` — no gateway change.

---

## AD-12 — Deployment split and Coturn placement

| Component  | Host                                  | Why                                                                                       |
| ---------- | ------------------------------------- | ----------------------------------------------------------------------------------------- |
| NestJS API | **Fly.io (unchanged)**                | Moving it would risk the Twilio platform. The softphone modules live in the same process. |
| PostgreSQL | Supabase (unchanged)                  | —                                                                                         |
| Redis      | Upstash (unchanged)                   | —                                                                                         |
| R2         | Cloudflare (unchanged)                | —                                                                                         |
| FreeSWITCH | Hetzner nbg1                          | Needs a public IP, UDP, and a stable egress for carrier allowlisting                      |
| Coturn     | Hetzner nbg1, same host, initial      | see below                                                                                 |
| fs-agent   | Hetzner nbg1, same host, loopback ESL | least privilege; no inbound port                                                          |

**API ↔ FreeSWITCH is outbound-only from the API side, and outbound-only from the
FreeSWITCH side.** Neither needs an inbound management port. The agent dials the API; the
API's commands arrive as responses to the agent's poll, so a stolen API credential cannot
reach ESL directly — it can only queue a command the agent will validate against its own
allowlist (originate/hangup/hold/dtmf/transfer only; **no `fs_cli` passthrough**).

**Coturn on the same host, initially.** Sizing (from the Hetzner research, 10 concurrent
PCMU calls, 40 % relayed): ≈ 160 kbit/s and ≈ 100 pps per call ⇒ ≈ 1.6 Mbit/s and ≈ 1 000 pps
total media, plus one extra copy for relayed legs (≈ 0.64 Mbit/s and 400 pps). Relay CPU is
memcpy plus DTLS for TURN-TLS; it is not the bottleneck at this scale. Disk is, because of
recordings (≈ 29 MB per call-hour per leg in µ-law WAV).

**Port 443 conflict — the real constraint, answered.** TURN over TLS on 443 and the website's
HTTPS both want TCP 443 on a public address. They cannot share one IP:port. Options:

| Option                                                        | Verdict                                                                                                                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coturn TLS on 443 of the **same** IP as the website           | **Impossible.** The site is served by Cloudflare Pages, not this server, so there is no conflict _today_ — but any future reverse proxy on this host would collide. |
| Coturn TLS on 443 of the FreeSWITCH host, site stays on Pages | **Chosen.** No conflict, because nothing else on the host binds 443. Documented as a constraint that must be re-checked if a reverse proxy is ever added.           |
| Coturn TLS on a second IP/host                                | The growth path; AD-14.                                                                                                                                             |

TURN is therefore: `3478/udp` + `3478/tcp` (STUN+TURN), `5349/tcp` (TURN-TLS),
`5349/udp` (DTLS), and `443/tcp` (TURN-TLS, for restrictive firewalls). Relay range is a
**narrow, documented** `49160-49200` UDP (41 ports ≈ 20 concurrent relayed calls at 2 ports
each) rather than the conventional `/16` — the brief forbids opening arbitrary UDP ranges, and
a 41-port window is small enough to review.

---

## AD-13 — Inbound calls, multi-device, and first-answer-wins

```
BulkVS INVITE ──> FreeSWITCH external profile (acl trusted-carriers, auth-calls=false)
                        │
                        │ dialplan: map DID -> user, set vars, POST nothing
                        ▼
              sofia originate to every registered device of that user (parallel)
                        │                    └─ a "call claim" record is created BEFORE ringing
                        ▼
              first 200 OK ──> fs-agent reports answer ──> API atomically claims
                        │                                        │
                        │                                        └─> cancel other legs (uuid_kill)
                        ▼
                   bridge to carrier
```

**Race safety.** The claim is `UPDATE softphone_calls SET answering_device_id = $1,
answered_at = now() WHERE id = $2 AND answering_device_id IS NULL RETURNING *`. A single
statement, so the database arbitrates; the loser sees zero rows and its leg is killed rather
than bridged. A late answer to a killed leg gets `SIP 480` from FreeSWITCH and cannot create
a second bridge — and even if it did, the API would reject the second answer event for the
same call id.

**"Cancelling" a ringing leg** is `uuid_kill <leg-uuid>`, not `uuid_kill all`, so the
caller's leg survives. The caller is preserved by construction: the caller's leg is the A-leg
and is never in the kill set.

**Push is notification, never registration.** A push wakes a device; the device re-registers
and then calls `POST /api/softphone/calls/:callId/answer-intent`, which returns a
short-lived (25 s) single-use token bound to `(callId, deviceId)`. Opening the app does not
create or re-ring anything; it only allows the _existing_ call to be answered by that device
if it is still ringing. A stale token is rejected.

**No devices registered** → the dialplan's voicemail branch runs in FreeSWITCH locally (it
does not depend on the API being reachable to accept the call).

---

## AD-14 — Sizing (summary; full table in `06-PURCHASE-READINESS.md`)

Hetzner prices verified 2026-12-06 [V]. German locations are `nbg1` and `fsn1`; `hel1` is
Helsinki. `CPX22` and larger and all `CCX` types are only in `nbg1`.

| Profile            | Build                                                              | Net €/mo | With 20 % AT VAT |
| ------------------ | ------------------------------------------------------------------ | -------- | ---------------- |
| Development        | CPX22 + 50 GB volume                                               | 27.35    | 32.82            |
| Initial production | **CPX32** + Primary IPv4 + Floating IPv4 + backups + 200 GB volume | 58.13    | 69.76            |
| Growth             | CCX23 (FreeSWITCH) + CPX22 (Coturn) + 2× IPv4 + 500 GB volume      | 160.38   | 192.46           |

Austrian B2B **with a VAT ID** → reverse charge, pay the net column. **Without** a VAT ID →
20 % Austrian VAT, not 19 % German [V].

**No simultaneous-call guarantee is asserted from vCPU count.** CX/CPX vCPU is a burstable
share with neighbour steal, so call quality fails through jitter and timer inaccuracy before
it fails through CPU saturation. The number in the readiness report is an _assumption to be
benchmarked_, and the benchmark procedure is in `07-DEPLOYMENT-RUNBOOK.md`.

---

## AD-15 — Recording and voicemail

- Recording is **off by default.** `SoftphoneSettings.recordingEnabled` defaults `false`, and
  `SoftphoneNumber.recordingPolicy` defaults `'off'`. The portal shows "Recording is off" and
  offers no toggle until the operator enables it per number — because two-party-consent law
  varies by state, and because the brief forbids enabling a recording feature merely because
  Twilio has one.
- When on: `RECORD_STEREO=true` (exact case, set **before** `record_session` [V]) → dual
  mono WAV, A-leg left, B-leg right. `RECORD_MIN_SEC` defaults to 3 in FreeSWITCH [V], which
  silently deletes short recordings; it is set to `1` and the API applies its own minimum.
- **Durable spool.** FreeSWITCH writes to `/var/lib/freeswitch/spool/recordings`. The agent
  uploads to R2, then calls `POST /api/softphone/recordings/:id/confirm` with the size and
  SHA-256 it computed. The API verifies against the R2 HEAD size, marks `storedAt`, and only
  then does the agent unlink the local file. **Local file survives R2 outage.** A reaper
  deletes spool files older than `SOFTPHONE_SPOOL_RETENTION_HOURS` (default 72) that have a
  confirmed remote copy, and refuses to delete unconfirmed ones.
- Playback is `GET /api/softphone/recordings/:id/media` behind JWT + ownership check,
  streaming `Cache-Control: private, no-store`. **No signed public URL exists**, so a leaked
  URL is not a leaked recording.
- **Voicemail** is recorded in FreeSWITCH (`voicemail` module not used; the dialplan's
  own `record_session` into the same spool) so it inherits the same durability and the same
  R2 path. Greeting is a stored WAV. **No transcription is offered** — there is no processor,
  and the brief forbids advertising one.
- **No SMS/MMS claim.** `SoftphoneNumber.capabilitiesSms` defaults `false` and the portal
  shows messaging as unavailable for the new provider.

---

## Unresolved external dependencies

These cannot be resolved locally and must be closed before production traffic:

| #   | Dependency                                                                           | Blocks                                 | Owner action           |
| --- | ------------------------------------------------------------------------------------ | -------------------------------------- | ---------------------- |
| U1  | BulkVS account enabled for termination + IP trunk created against the real public IP | any real call                          | portal                 |
| U2  | The real Hetzner egress IP                                                           | BulkVS IP allowlist                    | provision server       |
| U3  | BulkVS's authoritative signalling-source IP list (three FAQ pages disagree)          | carrier ACL                            | ask BulkVS             |
| U4  | BulkVS's RTP source ranges (not published anywhere)                                  | RTP firewall                           | ask BulkVS             |
| U5  | BulkVS billing increment                                                             | reconciliation maths                   | measure from CDRs      |
| U6  | BulkVS STIR/SHAKEN attestation level granted                                         | caller-ID reputation                   | call + measure         |
| U7  | BulkVS E911 record + dispatchable address per DID                                    | emergency (blocked by AD-4)            | out of scope           |
| U8  | A trusted TLS certificate for the WSS FQDN                                           | any browser registration in production | DNS + ACME             |
| U9  | `SIGNALWIRE_*` intent                                                                | nothing (unused)                       | developer confirmation |
| U10 | Which value `BULKVS_PRIMARY_TOKEN` holds                                             | nothing (not read)                     | developer confirmation |
| U11 | FreeSWITCH apt repository access (SignalWire PAT) or source build time               | image build                            | token or build budget  |

Every one of these is recorded again, with its effect, in `06-PURCHASE-READINESS.md` §17.
