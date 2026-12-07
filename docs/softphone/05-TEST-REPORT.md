# Test report

**Every result below was produced by running the command on this machine, on 2026-12-06.**
Nothing is reported as passing that was not executed. Where a suite was not run, that is
stated.

Where a test proves only part of a requirement, the gap is named — see §5.

---

## 1. Environment

| Item          | Value                                                               |
| ------------- | ------------------------------------------------------------------- |
| Host OS       | Windows 10/11 (win32), PowerShell host                              |
| Node          | v22.x (per `.nvmrc`)                                                |
| pnpm          | 11.0.0                                                              |
| Prisma client | 6.19.3                                                              |
| Database      | **not available locally** — no Postgres was reachable               |
| Redis         | **not available locally**                                           |
| FreeSWITCH    | **not available locally** — no daemon, no container runtime invoked |
| Coturn        | **not available locally**                                           |

That last group is the single most important caveat in this document. **Nothing in this
report proves that a real call works.** What it proves is that the logic that decides
whether a call _may_ be placed, what a call's state _becomes_ under a hostile event order,
whether a request _came from us_, and that the Twilio platform is untouched, all behave as
specified. See §5.

---

## 2. Baseline before any change

Recorded first, so a later failure can be attributed.

| Command                               | Result                       |
| ------------------------------------- | ---------------------------- |
| `pnpm -F @pstn-twilio/shared build`   | ✅ pass (ESM + CJS + DTS)    |
| `pnpm prisma:generate`                | ✅ pass, client 6.19.3       |
| `pnpm typecheck`                      | ✅ pass, exit 0, 3 projects  |
| `npx vitest run` in `packages/shared` | ✅ **85 passed / 3 files**   |
| `npx vitest run` in `apps/api`        | ✅ **509 passed / 45 files** |
| `npx vitest run` in `apps/web`        | ✅ **275 passed / 30 files** |

Baseline total: **869 tests passing.**

---

## 3. Final result

| Command                                   | Result                                           | Tests              |
| ----------------------------------------- | ------------------------------------------------ | ------------------ |
| `pnpm -F @pstn-twilio/shared build`       | ✅ pass                                          | —                  |
| `npx prisma format` (in `apps/api`)       | ✅ pass                                          | —                  |
| `npx prisma validate`                     | ✅ schema valid                                  | —                  |
| `pnpm prisma:generate`                    | ✅ pass, client 6.19.3                           | —                  |
| `pnpm typecheck`                          | ✅ pass, exit 0, **4** projects (fs-agent added) | —                  |
| `pnpm lint` (`eslint . --max-warnings=0`) | ✅ pass, exit 0                                  | —                  |
| `npx vitest run` in `packages/shared`     | ✅ pass                                          | **139** / 4 files  |
| `npx vitest run` in `apps/api`            | ✅ pass                                          | **595** / 48 files |
| `npx vitest run` in `apps/fs-agent`       | ✅ pass                                          | **45** / 2 files   |
| `npx vitest run` in `apps/web`            | ✅ pass                                          | **325** / 34 files |
| `pnpm build`                              | ✅ pass — see §4 for the temp-dir caveat         | —                  |

**Final total: 1 104 tests passing** (up from 869; +235 net).

Per-area breakdown of the new tests:

| Area                                   | Tests |
| -------------------------------------- | ----- |
| Destination policy (`packages/shared`) | 54    |
| Call-state machine (API)               | 49    |
| Credential, TURN and bridge auth (API) | 21    |
| Twilio preservation (API)              | 16    |
| Agent event normalisation              | 29    |
| Agent config, signing and SigV4        | 16    |
| Browser runtime invariants             | 29    |
| Call controls and vocabulary           | 12    |
| CSP origins                            | 9     |

---

## 4. Commands as executed, and two environment caveats

### 4.1 `pnpm test` (the recursive form) fails on this host

```
$ pnpm test
  apps/web test: Failed
   ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @pstn-twilio/web@0.0.0 test: `vitest run`
  Exit status 255
```

This reproduces on the **unmodified** baseline, before any change in this work: pnpm's
recursive runner captures child stdout through a pipe, and that fails on this host. The same
suites pass when each package is invoked directly, which is how every result in §3 was
produced. CI runs on Ubuntu, where the recursive form works.

### 4.2 `pnpm build` needs a writable `%TEMP%`

```
[vite:esbuild-transpile] remove C:\Users\…\Temp\esbuild-<hash>: Access is denied.
```

esbuild cannot delete its temporary transpile output from the system temp directory on this
host. The code is not involved: the build reaches "460 modules transformed" and fails during
cleanup. With `TEMP` pointed at a workspace-local directory the identical build succeeds:

```
$ TEMP=<workspace>/tmp/esbuild-temp pnpm build
✓ built in 42.01s
=== BUILD EXIT: 0 ===
```

No build output is affected; this is a host sandbox/AV interaction, and CI on Linux does not
hit it.

### 4.3 Nothing else was skipped

`prisma migrate deploy` was **not** run: there is no database. The migration SQL was
generated by `prisma migrate diff` and inspected by hand — see §6.

---

## 5. What is proven, and what is not

This section exists because reporting "1 104 tests pass" without it would be misleading.

### Proven by execution

| Claim                                                       | Proof                                                                                               |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Emergency numbers are refused, and refused _first_          | 54 destination-policy tests, including 17 emergency spellings                                       |
| International numbers are refused and never rewritten       | 6 non-NANPA cases; assertions on the returned value, not just the boolean                           |
| Premium-rate numbers are blocked                            | 3 forms of `900`                                                                                    |
| An arbitrary digit string is not accepted                   | The `^(\d+)$` anti-pattern is explicitly asserted against                                           |
| An answered call cannot become missed                       | The answered-call guard, plus 5 shuffled event streams                                              |
| A late SIP code cannot rewrite an answered call's duration  | `resolveCallOutcome` prefers the answer                                                             |
| Duplicate events get distinct dedupe keys                   | Agent normalisation tests                                                                           |
| Replayed bridge requests are refused                        | Timestamp skew, nonce reuse, body tampering, wrong secret                                           |
| TURN credentials follow the coturn `use-auth-secret` format | Fixed vector with an independently computed HMAC                                                    |
| SIP credentials are unguessable                             | 2 000 mints, zero collisions; format assertions                                                     |
| A WSS disconnect never redials                              | Exactly one INVITE across 3 connection failures, then a real `register()` after the backoff elapses |
| The call timer only starts at a confirmed answer            | progress → ringing, accepted → connecting, confirmed → answered, `answeredAt` null until then       |
| Exactly one ringback generator                              | Idempotent start; stopped on every terminal transition; only `ringback.ts` builds an audio graph    |
| A consent surface exists and cannot be dismissed            | The emergency notice renders as a `role="note"`                                                     |
| Twilio is untouched                                         | 16 preservation tests, including schema constraints and event names                                 |
| Every Twilio CSP origin survives                            | 9 tests, including byte-equality of the two `_headers` files                                        |

### NOT proven — requires a real server or carrier

| #   | Unverified                                    | Why it cannot be tested here | How it gets verified                         |
| --- | --------------------------------------------- | ---------------------------- | -------------------------------------------- |
| U1  | A browser can register against FreeSWITCH     | no media server              | Runbook §6                                   |
| U2  | Two-way audio over WSS + DTLS-SRTP            | no media path                | Runbook §7 (10 media scenarios)              |
| U3  | ICE with and without TURN                     | no TURN, no NAT              | Runbook §7                                   |
| U4  | DTMF reaches a PSTN IVR                       | no carrier                   | Runbook §7                                   |
| U5  | BulkVS accepts the INVITE and the caller ID   | no account in use            | Runbook §8                                   |
| U6  | Inbound DID → browser ringing                 | no carrier, no DID           | Runbook §8                                   |
| U7  | First-answer-wins on two real devices         | no second device             | Runbook §8                                   |
| U8  | Concurrent-call capacity                      | no hardware                  | Runbook §7 benchmark                         |
| U9  | Recording upload to R2 and playback           | no R2 credentials            | Runbook §9                                   |
| U10 | Job-level idempotency against a live Postgres | no database                  | CI against a Postgres service, or Runbook §5 |
| U11 | fs-agent ↔ real ESL                           | no FreeSWITCH                | Runbook §6                                   |
| U12 | The FreeSWITCH image builds and boots         | no container runtime used    | Runbook §2                                   |

**No SIPp or pjsua scenario was executed.** The test harness is documented
(`07-DEPLOYMENT-RUNBOOK.md` §6) with the exact commands, but nothing was run, so nothing is
claimed.

### Mocked in the executed tests

| Mock                        | Where                                          | Why it is honest                                                                                                                                             |
| --------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `softphoneApi` (HTTP layer) | `use-softphone-device.test.tsx`                | The runtime's job is what it does with responses, not how they are fetched. The HTTP layer itself is covered by the existing `api-client.test.ts` (6 tests). |
| `SoftphoneTransport`        | same                                           | This is what the interface exists for. JsSIP itself is not exercised.                                                                                        |
| `prisma`                    | nowhere — no service test uses a fake database | Service-level behaviour that depends on SQL is **not** claimed as tested.                                                                                    |
| `navigator.mediaDevices`    | `use-softphone-device.test.tsx`                | jsdom has no microphone; the permission-denied path is a real test, the granted path is a stub.                                                              |

---

## 6. Migration review

Generated, not hand-written:

```
npx prisma migrate diff \
  --from-schema-datamodel tmp/schema-before.prisma \
  --to-schema-datamodel apps/api/prisma/schema.prisma \
  --script
```

Result: **416 lines**, written to
`apps/api/prisma/migrations/20261206120000_softphone_freeswitch_bulkvs/migration.sql`.

| Check                                   | Result                                                                                                |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `DROP` / `TRUNCATE` present             | **none**                                                                                              |
| Columns removed from an existing table  | **none**                                                                                              |
| Constraints loosened                    | **none**                                                                                              |
| `ALTER TABLE` on any pre-existing table | exactly **one**: `users ADD COLUMN softphone_access BOOLEAN NOT NULL DEFAULT false`                   |
| `CREATE TABLE`                          | 12, all `softphone_*`                                                                                 |
| `CREATE TYPE`                           | 5 new enums                                                                                           |
| Reversible                              | yes — additive DDL is reversible by dropping the new objects, and the one `ADD COLUMN` by dropping it |

`ADD COLUMN … DEFAULT false` on Postgres 11+ is a metadata-only change: no table rewrite and
no lock on existing rows, so the migration does not degrade while `users` is live.

**Not executed against a database.** `prisma migrate deploy` was not run because no Postgres
was reachable. The SQL was inspected, and `prisma validate` confirms the data model matches.

---

## 7. Reproducing all of it

```bash
pnpm install
pnpm -F @pstn-twilio/shared build
pnpm prisma:format
pnpm prisma:generate
pnpm typecheck
pnpm lint
# per package, because `pnpm test` (recursive) fails on Windows hosts:
(cd packages/shared && npx vitest run)
(cd apps/api        && npx vitest run)
(cd apps/fs-agent   && npx vitest run)
(cd apps/web        && npx vitest run)
# build, with a writable temp dir on Windows:
TEMP=$PWD/tmp/esbuild-temp pnpm build
```

Which is the CI sequence from `.github/workflows/ci.yml`, unchanged — the new `apps/fs-agent`
package is a workspace member, so the existing recursive scripts pick it up with no workflow
edit.
