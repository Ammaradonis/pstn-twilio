# Rollback plan

The requirement: **disable the new platform without affecting any existing Twilio user,
number, call, recording, or application behaviour.**

That is achievable because the two platforms share infrastructure but nothing in the telephony
runtime. This document is ordered from the least to the most invasive action, and states at each
level exactly what stops working and what does not.

---

## Level 0 — Nothing to roll back

The platform ships **inert**: `SOFTPHONE_ENABLED` unset, `User.softphoneAccess` default
`false`, no number rows, no carrier configuration. In that state:

- `/softphone/*` renders and reports "not configured";
- no timer runs, no table is written, no credential is minted;
- the Twilio platform is bit-for-bit unaffected.

If you are here, there is nothing to undo.

---

## Level 1 — Turn the portal off (seconds, reversible)

```bash
flyctl secrets set SOFTPHONE_ENABLED=false -a pstn-twilio-api
```

**Effect:**

- `SoftphoneBootstrapDto.ready` becomes `false` with an explicit reason;
- `/softphone/dial` shows "Not configured" and the Call button is disabled;
- `/softphone/bridge/*` rejects every request (`bridgeReady` is false → the guard returns
  `not-configured`, fail closed);
- the maintenance timer stops.

**Calls already in progress on FreeSWITCH keep running.** Their media path never touches the
API. This is deliberate: an API-side kill switch must not cut off a live conversation.

**Twilio:** unaffected. The module is still mounted; nothing it does is reachable.

To restore: set it back to `true`. Nothing else changed.

---

## Level 2 — Revoke all device access (minutes, reversible)

```sql
UPDATE users SET softphone_access = false;
UPDATE softphone_credentials SET revoked_at = now() WHERE revoked_at IS NULL;
UPDATE softphone_devices SET revoked_at = now(), link_state = 'disabled' WHERE revoked_at IS NULL;
```

**Effect:** every SIP registration fails at its next REGISTER, and no new credential can be
minted. Browsers already loaded show `auth-failed` and require a manual reconnect, which will
fail.

**To reclaim registrations immediately** rather than waiting for expiry:

```bash
fs_cli -x "sofia profile internal flush_inbound_reg"
```

**Twilio:** unaffected.

To restore: set `softphone_access = true` for the accounts that should have it. Credentials are
re-minted automatically on the next device load — revocation is not a one-way door.

---

## Level 3 — Stop the media server (minutes, disruptive to softphone only)

```bash
systemctl stop fs-agent freeswitch coturn
```

**Effect:** all softphone calling and inbound ringing stops. Existing calls drop.

**Twilio:** unaffected. The API keeps serving `/api/voice/*`, `/api/voice-app/*`, every console
route and every Twilio webhook. Nothing in those paths imports the softphone module, which
`apps/api/src/softphone/twilio-preservation.test.ts` asserts on every CI run.

To restore: `systemctl start coturn freeswitch fs-agent` (that order), then confirm the health
check.

---

## Level 4 — Take the portal out of the UI (deploy-time, reversible)

Revert `apps/web/src/app.tsx` and `apps/web/src/components/require-auth.tsx` to remove the
`/softphone/*` branch and the router exception, then redeploy Pages.

**Effect:** `/softphone/*` falls through to `NotFound`. The code-split chunk (`softphone-app-*.js`,
82 kB) and `JsSIP-*.js` (242 kB) are simply no longer requested.

**Twilio:** unaffected — but **run `require-auth.test.tsx` before deploying.** That file is the
regression proof that the two `experience` redirects still behave as before. Removing the
exception without care is the one way this rollback could affect a Twilio user: a `voice`
account could stop being redirected to `/voice`.

---

## Level 5 — Take the modules out of the API (deploy-time, reversible)

Revert the `SoftphoneModule` import in `apps/api/src/app.module.ts` and redeploy.

**Effect:** no `/api/softphone/*` route exists at all. Cleaner than Level 1 if the goal is
"remove, not disable".

**Twilio:** unaffected. This is the reason the module is a single import rather than a
diffuse set of controllers.

---

## Level 6 — Database (the most invasive; still non-destructive)

The migration is additive: 12 new tables, 5 new enums, and one nullable-free column with a
default on `users`.

```sql
-- Reversible in one statement, and it is the ONLY change to an existing table.
ALTER TABLE users DROP COLUMN softphone_access;
```

**Leave the `softphone_*` tables in place.** They hold the audit history and the call ledger;
dropping them destroys the evidence of what happened. There is no operational reason to drop
them, and doing so frees an inconsequential amount of space.

If they genuinely must go, drop them in dependency order:

```sql
DROP TABLE IF EXISTS softphone_voicemails, softphone_recordings, softphone_cdr_reconciliations,
                     softphone_bridge_commands, softphone_call_events, softphone_call_legs,
                     softphone_call_intents, softphone_calls, softphone_numbers,
                     softphone_credentials, softphone_devices, softphone_settings;
DROP TYPE IF EXISTS "SoftphoneCallStatus", "SoftphoneCallDirection", "SoftphoneLegRole",
                    "SoftphoneRecordingStatus", "TelephonyProvider";
```

**Before dropping anything: export the call ledger and the recordings metadata.** They are the
only record of calls that were placed and billed.

**Twilio:** no Twilio table was touched by the migration, so no Twilio rollback step exists. That
is asserted by `twilio-preservation.test.ts` (sixteen tests, including the `NOT NULL` status of
`PhoneNumber`'s Twilio columns and the single-member `WebhookProvider` enum).

---

## What must NOT be done when rolling back

| Never                                              | Why                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delete Twilio resources "while we're in here"      | Out of scope, and irreversible                                                                                                                    |
| Rename or drop `twilio_*` columns                  | Breaks the live platform                                                                                                                          |
| Run `prisma migrate reset`                         | Destroys production data on both platforms                                                                                                        |
| Change the CSP back to a hand-edited file          | The scripted path (`scripts/softphone/csp-origins.mjs --remove --host …`) preserves every existing origin and checks the two files stay identical |
| Point a BulkVS DID at a Twilio number              | Cross-provider routing is not implemented and would be untested                                                                                   |
| Revoke the BulkVS trunk before stopping FreeSWITCH | The carrier would keep sending INVITEs to a host that has stopped answering; stop the media server first, then the trunk                          |
| Assume an API restart drops calls                  | It does not — media never traverses the API. To end calls, stop FreeSWITCH                                                                        |

---

## Verification after any rollback

```bash
# 1. Twilio still works — the platform's own gates
curl -s https://api.bestsoftphone.site/api/health/twilio
npx --filter @pstn-twilio/api exec tsx --env-file=../../.env scripts/twilio-sync.ts verify
# must exit 0

# 2. The console still loads and its device still registers
open https://bestsoftphone.site/numbers/<id>/dial

# 3. The voice app still loads
open https://bestsoftphone.site/voice

# 4. The new portal is clearly disabled rather than half-working
open https://bestsoftphone.site/softphone/dial
# must show "Not configured" with a reason, not an error and not a spinner
```

`twilio-sync verify` exiting 0 is the single strongest signal that the Twilio platform is intact,
because it diffs the live Twilio account against the database and the expected URLs field by
field.

---

## Recovery point objective

| Layer       | Data at risk on rollback        | Recoverable from |
| ----------- | ------------------------------- | ---------------- |
| Portal UI   | none                            | git              |
| API modules | none                            | git + redeploy   |
| FreeSWITCH  | configuration                   | Ansible + git    |
| Database    | softphone tables (if dropped)   | Supabase backups |
| Recordings  | none — R2 objects are untouched | R2               |
| **Twilio**  | **nothing**                     | —                |
