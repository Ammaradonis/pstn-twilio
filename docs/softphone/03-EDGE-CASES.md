# Edge cases — what is handled, and what proves it

Every row names the failure and the test that covers it. **Only tests that were actually
executed are marked ✅.** Anything marked ◐ is implemented and reasoned about but cannot be
proven without real infrastructure; anything marked ✗ is deliberately not implemented, with
the reason given.

Test files referenced:

- `dial` = `packages/shared/src/softphone/dial-policy.test.ts`
- `state` = `apps/api/src/softphone/softphone-call-state.test.ts`
- `sec` = `apps/api/src/softphone/softphone-security.test.ts`
- `pres` = `apps/api/src/softphone/twilio-preservation.test.ts`
- `agent` = `apps/fs-agent/src/normalize.test.ts` + `agent.test.ts`
- `rt` = `apps/web/src/softphone/hooks/use-softphone-device.test.tsx`
- `ui` = `apps/web/src/softphone/components/call-controls.test.tsx` + `pages/call-vocabulary.test.tsx`
- `csp` = `apps/web/src/softphone/lib/csp-origins.test.ts`

---

## 1. Signalling

| #    | Failure                             | Handling                                                                                                                                                                   | Test                                               |
| ---- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1.1  | SIP 401 / 407                       | Distinct `sip_401` / `sip_407` outcome; message says "reconnect to refresh the credential". Transport reports `auth-failed`, recovery stops looping and requires the user. | `state`, `rt` ✅                                   |
| 1.2  | SIP 403                             | `sip_403`, message names the two real causes (caller ID not owned, destination blocked).                                                                                   | `state` ✅                                         |
| 1.3  | SIP 404                             | "That number does not exist."                                                                                                                                              | `state`, `ui` ✅                                   |
| 1.4  | SIP 408                             | Mapped to `NO_ANSWER`, not `FAILED`.                                                                                                                                       | `state` ✅                                         |
| 1.5  | SIP 480                             | `NO_ANSWER` — "temporarily unavailable".                                                                                                                                   | `state` ✅                                         |
| 1.6  | SIP 486                             | `BUSY` with the word "busy". Never confused with 603.                                                                                                                      | `state`, `ui` ✅                                   |
| 1.7  | SIP 488                             | `FAILED` with a **codec** explanation, not a generic one.                                                                                                                  | `state`, `ui` ✅                                   |
| 1.8  | SIP 503                             | `FAILED`, "carrier temporarily unavailable".                                                                                                                               | `state` ✅                                         |
| 1.9  | SIP 603                             | `BUSY`/declined, with the screening-app explanation.                                                                                                                       | `state` ✅                                         |
| 1.10 | Unknown SIP code                    | `outcomeForSipResponse` returns null and the caller falls back to the hangup cause; never invents an outcome.                                                              | `state` ✅                                         |
| 1.11 | Registration expiry                 | Keepalive re-registers while the tab is visible; never issues an INVITE.                                                                                                   | `rt` ✅                                            |
| 1.12 | WSS abnormal closure                | Mapped to `reconnecting`; bounded exponential backoff with jitter; after 5 attempts requires a manual action.                                                              | `rt` ◐ (timers asserted at the first backoff step) |
| 1.13 | Authentication failure              | Separate `auth-failed` state; automatic recovery refuses to retry the same password.                                                                                       | `rt` ✅                                            |
| 1.14 | Carrier DNS / SRV failure           | Surfaced by the gateway state reported through the bridge; `GATEWAY_DOWN` maps to a specific message telling the operator to check the provider page.                      | `state` ✅, gateway probe ◐                        |
| 1.15 | Duplicate INVITE                    | `dedupeKey` includes the ESL `Event-Sequence`, so two frames differ; a re-delivered batch collapses on the unique constraint.                                              | `agent`, `state` ✅                                |
| 1.16 | Missing ACK / missing BYE           | Bounded by session timers and by `execute_on_answer` hard ceilings rather than by tracking the ACK.                                                                        | config only ◐                                      |
| 1.17 | Late CANCEL                         | `ORIGINATOR_CANCEL` → `CANCELED`; a late CANCEL cannot un-answer because the answered guard runs first.                                                                    | `state` ✅                                         |
| 1.18 | Duplicate BYE                       | Terminal statuses are final; a second hangup event is `already-terminal`.                                                                                                  | `state` ✅                                         |
| 1.19 | Network transition (Wi-Fi → mobile) | `online`/`visibilitychange` re-registers; an active call keeps its controls and is never redialled.                                                                        | `rt` ✅ (I2, I3)                                   |

## 2. Media

| #   | Failure                                     | Handling                                                                                                                                                                                                     | Test     |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| 2.1 | No audio (ICE failure)                      | One-way-audio is impossible to _test_ without media endpoints; the configuration that causes it is addressed directly (`apply-candidate-acl` set explicitly, `rtp-secure-media` absent for DTLS).            | config ◐ |
| 2.2 | One-way audio                               | Same as 2.1. The diagnostics page separates "registered" from "media available" so the two are not conflated.                                                                                                | ◐        |
| 2.3 | Intermittent audio / jitter                 | Out of scope for unit tests; the runbook's benchmark procedure measures it on real hardware.                                                                                                                 | ◐        |
| 2.4 | Microphone permission denied                | Detected before a credential is minted; link state becomes `media-unavailable`; no credential is issued.                                                                                                     | `rt` ✅  |
| 2.5 | Audio device removed / Bluetooth disconnect | Delegated to the browser's own device handling rather than storing a device id that can vanish; documented in the Devices page.                                                                              | ◐        |
| 2.6 | DTLS failure                                | Cannot occur silently: 1.11.2+ verifies the DTLS client certificate against the SDP fingerprint, so a mismatch fails the call rather than downgrading. Version pinned in the image.                          | ◐        |
| 2.7 | TURN failure                                | TURN being unconfigured is reported as `not-configured` in diagnostics, never as healthy. A relay that refuses an allocation surfaces as no media, and the diagnostics page names TURN as a candidate cause. | ◐        |
| 2.8 | RTP port blockage                           | Narrow documented window; the firewall matrix ties it to `vars.xml`.                                                                                                                                         | config ◐ |
| 2.9 | Media works, then breaks after hold         | `media_hold_timeout` is 30 min (vs 30 s for an active call), so a legitimate hold is not killed; `force-hold`/re-INVITE behaviour is FreeSWITCH's own.                                                       | config ◐ |

**This is the honest boundary:** media correctness on a real network cannot be established
by unit tests. `06-PURCHASE-READINESS.md` §17 lists exactly which media properties remain
unverified and `07-DEPLOYMENT-RUNBOOK.md` §7 gives the procedure that verifies them.

## 3. Call control

| #    | Failure                            | Handling                                                                                                                                                           | Test                                         |
| ---- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| 3.1  | Hold / resume                      | State toggles `answered ↔ held` (same rank); the answered fact is preserved so a late failure cannot un-answer.                                                    | `state`, `rt` ✅                             |
| 3.2  | Transfer                           | Blind transfer only, and the target must match `^[A-Za-z0-9_*-]{1,40}$` — a dialplan extension, never a raw dial string, so it cannot originate an arbitrary call. | `sec` ◐ (validated in the agent's allowlist) |
| 3.3  | DTMF                               | Only `0-9*#A-Dw` accepted, server-side and in the agent; RFC 4733 out. If an IVR ignores keys, the call page reports the SIP leg rather than blaming the network.  | `ui`, allowlist ◐                            |
| 3.4  | Early media / ringback             | One ringback generator; `progress` → `ringing` (never `answered`); `progress_media` also maps to ringing.                                                          | `rt`, `state` ✅                             |
| 3.5  | Busy / decline                     | Distinct `busy` / `declined` states with different sentences. Decline sends 486 so the caller keeps ringing elsewhere.                                             | `rt`, `ui` ✅                                |
| 3.6  | Caller hangup                      | `CHANNEL_HANGUP_COMPLETE` → terminal; timers from the completing leg only.                                                                                         | `state` ✅                                   |
| 3.7  | Browser hangup                     | Explicit local transition, ringback stopped, controls released.                                                                                                    | `rt` ✅                                      |
| 3.8  | Simultaneous answer on two devices | Single conditional `UPDATE ... WHERE answering_device_id IS NULL`; the loser updates zero rows and is told who won.                                                | design ◐ (no DB in unit tests)               |
| 3.9  | Long-running call                  | `execute_on_answer=sched_hangup +60m` plus the carrier's own ceiling.                                                                                              | config ◐                                     |
| 3.10 | Network loss during a call         | Controls preserved; no redial; server-side reconciliation ends the call when the media stops.                                                                      | `rt` ✅ (I2), reconciliation ◐               |

## 4. Authorization and fraud

| #    | Failure                      | Handling                                                                                                                                                                     | Test                                         |
| ---- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 4.1  | Intent reuse                 | Atomic `updateMany` guarded on `consumedAt IS NULL`; a second attempt updates zero rows. A retry for the **same** call id is allowed (idempotent), anything else is refused. | design ◐                                     |
| 4.2  | Intent expiry                | 2-minute TTL enforced in the same WHERE clause.                                                                                                                              | design ◐                                     |
| 4.3  | Unauthorized destination     | Refused at three independent layers (shared policy → dialplan → carrier).                                                                                                    | `dial` ✅                                    |
| 4.4  | Emergency number             | Refused **before** any other rule, in the policy and in the dialplan.                                                                                                        | `dial`, `ui` ✅                              |
| 4.5  | Premium rate                 | `900`/`976` blocked before the NANPA path.                                                                                                                                   | `dial` ✅                                    |
| 4.6  | International / non-NANPA    | Refused with `unsupported_destination_country`; never rewritten into a NANPA number.                                                                                         | `dial` ✅                                    |
| 4.7  | Arbitrary caller ID          | Impossible by construction: the caller ID is the DID's own E.164 from the intent, and a missing value hangs up 503 rather than dialling.                                     | `dial` ✅ (ownership checks)                 |
| 4.8  | SIP brute force              | Per-device 256-bit credentials, 12 h TTL, per-IP throttling on credential minting, fail2ban on the host.                                                                     | `sec` ✅ (entropy/format), throttling ◐      |
| 4.9  | TURN abuse                   | `use-auth-secret` short-lived credentials, per-user and total quotas, bandwidth caps, private-range peers denied.                                                            | `sec` ✅ (credential format), quotas ◐       |
| 4.10 | Bridge request replay        | HMAC + 5-minute skew + single-use nonce; a replayed nonce is refused.                                                                                                        | `sec` ✅                                     |
| 4.11 | CDR forgery                  | Only the bridge can post events, and only with a valid HMAC over the body hash.                                                                                              | `sec` ✅                                     |
| 4.12 | Event Socket exposure        | Binds `127.0.0.1`; no firewall rule; reached only by the bridge; the API has no ESL path at all.                                                                             | `pres` ✅ (no ESL import), config ◐          |
| 4.13 | Ghost call / runaway billing | Six independent bounds: session timers, RTP timeout, `media_timeout`, `sched_hangup`, carrier ceiling, reconciliation.                                                       | `state` ✅ (media timeout mapping), config ◐ |
| 4.14 | Concurrent / daily limits    | Checked before an intent is minted; `concurrent_limit_reached` / `daily_limit_reached` are distinct reasons.                                                                 | design ◐                                     |

## 5. Persistence and integrity

| #   | Failure                            | Handling                                                                                                                          | Test                                     |
| --- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 5.1 | Duplicate event                    | `SoftphoneCallEvent.dedupeKey` UNIQUE; a duplicate is recorded once and applied once.                                             | `agent` ✅ (distinct keys), uniqueness ◐ |
| 5.2 | Out-of-order events                | `reduceCallState` with the answered-call guard; a shuffled stream that observed the answer always ends answered.                  | `state` ✅                               |
| 5.3 | Answered call becomes missed       | Impossible: the answered guard runs before the rank comparison.                                                                   | `state` ✅                               |
| 5.4 | Wrong leg's duration               | Duration comes from the answering leg; a B-leg cause only explains a failure.                                                     | `state` ✅                               |
| 5.5 | FreeSWITCH restart leaves zombies  | The bridge reconnects; the API marks an unanswered call whose event stream stopped as stale rather than leaving it "in progress". | `agent` ◐                                |
| 5.6 | Missing final CDR                  | Reconciliation compares billable seconds against the carrier; `CARRIER_MISSING` is a first-class verdict.                         | design ◐                                 |
| 5.7 | R2 upload failure                  | Local spool file is **kept** until the API confirms size and hash; the reaper never deletes an unconfirmed file.                  | design ◐                                 |
| 5.8 | Recording marked ready but missing | `storedAt` only after a size-verified confirmation; playback refuses an unstored row with a 404 rather than serving nothing.      | design ◐                                 |
| 5.9 | Duplicate recording row            | `@@unique([provider, providerRecordingId])`.                                                                                      | schema ✅                                |

## 6. Twilio preservation

All ✅, in `pres` and the pre-existing 275 web / 509 API tests.

| #    | Property                                                                  | Proof  |
| ---- | ------------------------------------------------------------------------- | ------ |
| 6.1  | No softphone file imports Twilio code, the SDK, or the web device runtime | `pres` |
| 6.2  | Every pre-existing Socket.IO event name is unchanged                      | `pres` |
| 6.3  | New events are namespaced `softphone.*` and cannot collide                | `pres` |
| 6.4  | Every Twilio model, identifier column and uniqueness constraint is intact | `pres` |
| 6.5  | `PhoneNumber`'s Twilio columns are still NOT NULL                         | `pres` |
| 6.6  | `WebhookProvider` still has exactly one member                            | `pres` |
| 6.7  | No Twilio model gained a softphone relation                               | `pres` |
| 6.8  | `/webhooks` is still excluded from the `/api` prefix                      | `pres` |
| 6.9  | Every Twilio webhook route still exists                                   | `pres` |
| 6.10 | Every `/voice/*` and console route still exists                           | `pres` |
| 6.11 | The new portal has exactly one ringback generator                         | `pres` |
| 6.12 | All existing Twilio origins remain in both CSP files                      | `csp`  |
| 6.13 | The two CSP files are byte-identical                                      | `csp`  |

## 7. Deliberately not implemented

| #   | Thing                            | Why                                                                                                                                    |
| --- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 7.1 | Emergency calling (911/112)      | No compliant route or dispatchable location. Refused in three layers. AD-4.                                                            |
| 7.2 | International dialling           | BulkVS documents no international termination and no rate card. AD-3.                                                                  |
| 7.3 | STIR/SHAKEN self-signing         | Attestation level and failure behaviour are undocumented; signing would be a claim we cannot substantiate. `02-PROVIDER-BULKVS.md` §5. |
| 7.4 | Voicemail transcription          | No processor exists. Advertising it would be false.                                                                                    |
| 7.5 | SMS / MMS on the new number      | A separate provisioned capability; defaulted off and not advertised.                                                                   |
| 7.6 | Attended transfer                | Needs an in-dialog REFER and a second browser leg; the shipped dialplan does not enable it, so it is not advertised.                   |
| 7.7 | SignalWire integration           | Not required by this architecture; adapter declared and unreachable. `01-ARCHITECTURE.md` AD-2.                                        |
| 7.8 | Multi-region FreeSWITCH failover | A single media server is a stated single point of failure (`06-PURCHASE-READINESS.md` §16), not a hidden one.                          |
