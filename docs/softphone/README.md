# Softphone platform — documentation index

An independent browser softphone on **FreeSWITCH + BulkVS**, added alongside the existing
Twilio platform. The Twilio implementation is unchanged.

Start with the audit if you want to know what was there before, and with the readiness
report if you are deciding whether to spend money.

| Document                                               | What it answers                                                                                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [`00-AUDIT.md`](00-AUDIT.md)                           | What already existed, what was reused, what was added, and the exact list of files changed in the existing tree.                                |
| [`01-ARCHITECTURE.md`](01-ARCHITECTURE.md)             | The 15 numbered decisions behind the design, with the verified provider facts each one rests on.                                                |
| [`02-PROVIDER-BULKVS.md`](02-PROVIDER-BULKVS.md)       | What BulkVS actually is, what it does not support, and the four claims in the original requirements document that turned out to be wrong.       |
| [`03-EDGE-CASES.md`](03-EDGE-CASES.md)                 | Every failure path, and the test that covers it — with ✅ for executed, ◐ for reasoned-but-unproven, ✗ for deliberately absent.                 |
| [`04-SECURITY.md`](04-SECURITY.md)                     | Threat model, the four authentication mechanisms, TURN and SIP hardening, secret handling, and the residual risks stated plainly.               |
| [`05-TEST-REPORT.md`](05-TEST-REPORT.md)               | Every command run, the real result, what was mocked, and **what is not proven**.                                                                |
| [`06-PURCHASE-READINESS.md`](06-PURCHASE-READINESS.md) | Server, cost, firewall, DNS, TLS, carrier setup, capacity, and 15 remaining untested assumptions.                                               |
| [`07-DEPLOYMENT-RUNBOOK.md`](07-DEPLOYMENT-RUNBOOK.md) | Step-by-step provisioning and the manual verification that must follow it.                                                                      |
| [`08-ROLLBACK.md`](08-ROLLBACK.md)                     | Six levels of rollback, least invasive first, each with what stops and what does not.                                                           |
| [`09-DEPLOYMENT-LOG.md`](09-DEPLOYMENT-LOG.md)         | What happened on first contact with real hardware: the 13 defects only a deployment found, each with its fix, and exactly what is verified now. |
| [`11-DIAL-PAGE-FRONTEND.md`](11-DIAL-PAGE-FRONTEND.md) | The Dial page: what it shows, the API and SIP contract it consumes, what was verified, the blockers, and readiness by area.                     |
| [`reference/`](reference/)                             | Three citation-backed research documents: BulkVS, FreeSWITCH/WebRTC, Hetzner sizing.                                                            |

Infrastructure code lives in [`../../infra/`](../../infra/README.md).

---

## The four things worth knowing before reading anything else

**1. Emergency calling is not available, and is refused in three independent layers.**
BulkVS E911 is a US/Canada service with a registered dispatchable location. This line has
neither a US address nor any route to Austrian emergency services. Registering a US address
for a user in Vienna would be a false statement to a dispatch system. The dialer says so
permanently, the API refuses the number, and the dialplan answers and hangs up without
bridging. See `01-ARCHITECTURE.md` AD-4.

**2. This platform dials US and Canada only.** No international path exists. An Austrian
number is refused with a specific reason, never silently rewritten. Enforced in the shared
policy, in the FreeSWITCH dialplan, and in the carrier account. AD-3.

**3. Three of the original requirements document's technical claims were wrong**, and the
implementation follows the verified behaviour instead:

- `P-Asserted-Identity: <sip:+1NPANXXXXXX@https://bulkvs.com>` — unsupported by any BulkVS
  source, and not a valid SIP URI form. (§`02-PROVIDER-BULKVS.md` §4)
- "BulkVS bills in 6-second increments" — BulkVS publishes no increment at all. (ibid §7)
- A list of FreeSWITCH modules that **do not exist** (`mod_g711`, `mod_pcm`, `mod_dtmf`,
  `mod_tls`, `mod_dtls`), plus `rtp-keepalive`, `<X-PRE-POOL-PASSWORD>`, and using
  `rtp-secure-media` for browser DTLS — which would have broken every call.
  (see `reference/freeswitch-webrtc-reference.md`)

**4. Nothing here has been tested against a real carrier, and one call has not been placed.**
1 104 automated tests pass. They prove the destination policy, the call-state machine, the
credential design, the bridge authentication, and that Twilio is untouched. They do **not**
prove that audio flows. `05-TEST-REPORT.md` §5 and `06-PURCHASE-READINESS.md` §17 list exactly
what remains unverified.

---

## Fastest useful commands

```bash
# Does it still build and pass?  (CI sequence, unchanged)
pnpm install && pnpm -F @pstn-twilio/shared build
pnpm prisma:format && pnpm prisma:generate
pnpm typecheck && pnpm lint
(cd packages/shared && npx vitest run)
(cd apps/api        && npx vitest run)
(cd apps/fs-agent   && npx vitest run)
(cd apps/web        && npx vitest run)
pnpm build

# Is the Twilio platform still intact?  (the strongest single signal)
pnpm --filter @pstn-twilio/api exec tsx --env-file=../../.env scripts/twilio-sync.ts verify

# What does the new platform think is wrong?
curl -s -H "Authorization: Bearer $TOKEN" \
  https://api.bestsoftphone.site/api/softphone/diagnostics | jq '.callingOperational, .checks'

# Add the WSS origins to both CSP files, safely and idempotently
node scripts/softphone/csp-origins.mjs --host sip.bestsoftphone.site
node scripts/softphone/csp-origins.mjs --host sip.bestsoftphone.site --check
```

## The portal

`/softphone/*` — dialer, call history, recordings, device, diagnostics. Code-split: a console
user downloads neither `softphone-app-*.js` (82 kB) nor `JsSIP-*.js` (242 kB).

Access requires `User.softphoneAccess = true` **and** `SoftphoneSettings.enabled = true`. It is
deliberately not derived from `User.experience`: an account can use the console, the voice app,
the softphone portal, or none of them, independently.
