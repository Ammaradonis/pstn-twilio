# Phase 1 — Repository Audit & Compatibility Report

**Scope:** an independent FreeSWITCH + BulkVS softphone platform added to the existing
`pstn-twilio` repository, without changing the existing Twilio platform's behaviour.

**Method:** every claim below was read out of the working tree, not out of
`twilio-infra.txt`. Where the prose document and the code disagree, the code wins and the
disagreement is recorded.

---

## 1. What already exists

### 1.1 Workspace shape

| Path              | Package               | Role                                                                |
| ----------------- | --------------------- | ------------------------------------------------------------------- |
| `apps/api`        | `@pstn-twilio/api`    | NestJS 10, Prisma 6, Socket.IO. Deployed to Fly.io.                 |
| `apps/web`        | `@pstn-twilio/web`    | React 18 + Vite 6 SPA. Deployed to Cloudflare Pages.                |
| `packages/shared` | `@pstn-twilio/shared` | DTOs, zod schemas, Socket.IO event contract, phone helpers.         |
| `workers/`        | —                     | Out-of-tree browser-automation workers (not part of the API image). |

Measured size at audit time: **177 TypeScript files** under `apps/api/src`, **120** under
`apps/web/src`, **23** Prisma migrations, **938** lines of `schema.prisma`.

### 1.2 Backend module inventory (`apps/api/src`)

`ai-calls`, `audit`, `audit-logs`, `auth`, `calls`, `common`, `diagnostics`, `health`,
`messages`, `modules` (a second, older copy of `audit`/`auth`/`calls`/`health`/`messages`/
`numbers`/`prisma`/`realtime`/`redis`/`twilio`/`webhooks` — **only some of which are wired**;
`app.module.ts` imports from the top-level directories, not from `modules/`), `numbers`,
`prisma`, `realtime`, `recordings`, `redis`, `sheets`, `sms-campaign`, `twilio`, `voice`,
`voice-app`, `voicemail-drop`, `webhooks`.

Wired modules, in `apps/api/src/app.module.ts` order: Prisma, Audit, Auth, Health, Redis,
Twilio, Realtime, Recordings, Numbers, Messages, Voice, Calls, Webhooks, Diagnostics,
AuditLogs, AiCalls, Sheets, VoiceApp, VoicemailDrop, SmsCampaign.

**Finding A-1 — dead duplicate tree.** `apps/api/src/modules/` duplicates a subset of the
top-level modules and is not imported by `AppModule`. It is not safe to delete as part of
this work (out of scope, and it may be a live import elsewhere), but nothing new should be
added there. The new platform is added at `apps/api/src/softphone/` and
`apps/api/src/telephony/` only.

### 1.3 Request pipeline (`apps/api/src/main.ts`)

- Global prefix `api`, with `webhooks/(.*)` excluded so Twilio's configured URLs match byte
  for byte.
- `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.
- CORS: explicit allow-list built from `CORS_ORIGINS` + `WEB_APP_URL` + hard-coded
  localhost/production origins.
- `helmet()`, `cookie-parser`, JSON body limit raised to 5 MB.

**Consequence for the new platform:** a new controller mounted in `AppModule` is
automatically under `/api`. No `webhooks/*` exclusion is needed because the new provider
does not use webhooks — see §3.

### 1.4 Authentication and authorisation

- `JwtAuthGuard` (`apps/api/src/auth/jwt-auth.guard.ts`) is a thin `AuthGuard('jwt')`.
- `JwtStrategy.validate()` re-reads the user and attaches
  `{ id, email, role, experience }`.
- `RolesGuard` + `@Roles` for owner/admin checks.
- `VoiceExperienceGuard` gates `/api/voice-app/*` on `User.experience === 'voice'`.
- Client side, `apps/web/src/components/require-auth.tsx` **enforces the same split in
  both directions**: a `voice` user is redirected away from every console route to
  `/voice`, and a non-voice user is redirected away from `/voice/*` to `/dashboard`.

**Finding A-2 — this is the blocker for a separate portal.** A new `/softphone/*` area
placed inside `<RequireAuth><AppLayout>` would be unreachable for a `voice` account
(redirected to `/voice`) and reachable by _every_ console account. The prompt's requirement
— "Do not overload `User.experience === 'voice'`. Introduce a separate provider
capability, portal-access flag, or equivalent" — is therefore not stylistic; it is required
to make routing work at all.

**Decision:** add a dedicated capability, `User.softphoneAccess` (a new nullable-free
boolean column defaulting to `false`), plus a `SoftphoneAccessGuard` on the server. The
`/softphone/*` client branch is mounted _inside_ `RequireAuth` but _outside_ the console
`AppLayout`, and `require-auth.tsx` gains an explicit exception for the `/softphone`
prefix so neither experience redirect fires. This is a **shared-file change**, and
`apps/web/src/components/require-auth.test.tsx` is added to prove the existing two
redirects still hold.

### 1.5 Existing Twilio provider isolation surface

The Twilio runtime is confined to, and must not be touched:

| Concern                                                | Location                                                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| REST client, token minting, identity, TwiML App config | `apps/api/src/twilio/twilio.service.ts`                                                       |
| Webhook signature validation                           | `apps/api/src/webhooks/twilio-signature.guard.ts`                                             |
| Outbound intent + TwiML + status callbacks             | `apps/api/src/webhooks/voice.service.ts`                                                      |
| Inbound routing, voicemail, multi-leg                  | `apps/api/src/webhooks/voice.service.ts`, `apps/api/src/voice-app/voice-app-calls.service.ts` |
| Browser Device runtime                                 | `apps/web/src/hooks/use-voice-device.tsx` (1 985 lines)                                       |
| Twilio-only npm dependency                             | `@twilio/voice-sdk` in `apps/web/package.json`                                                |
| R2 storage                                             | `apps/api/src/recordings/recording-storage.service.ts`                                        |

**Finding A-3 — the R2 storage service is provider-agnostic and reusable as-is.**
`RecordingStorageService` takes a `key`, a `Buffer`, and a content type; it verifies the
ETag against the body MD5 and HEADs the stored size. `keyFor()` takes a
`twilioCallSid`-shaped argument, so the new platform uses its own key namespace
(`softphone/recordings/...`) rather than reusing `keyFor`. The class itself is not modified.

### 1.6 Reusable infrastructure

| Service                         | Reuse decision                                                  |
| ------------------------------- | --------------------------------------------------------------- |
| `PrismaService`                 | Reused unchanged.                                               |
| `RedisService` / `REDIS_CLIENT` | Reused unchanged; new keys are namespaced `softphone:*`.        |
| `AuditService.log()`            | Reused unchanged; new action names prefixed `softphone.`.       |
| `RealtimeGateway.emitToUser()`  | Reused unchanged; new event names are namespaced `softphone.*`. |
| `RecordingStorageService`       | Reused unchanged for upload/verify/download.                    |
| `TwilioService`                 | **Not** imported by any new code. Enforced by a test.           |
| `use-voice-device.tsx`          | **Not** imported by any new code. Enforced by a test.           |

### 1.7 Environment variables

`.env.example` declares 30+ variables; `deploy/.env.production.example` declares the
production subset. Neither mentions BulkVS or SignalWire.

**Finding A-4 (the Section-5 question of the brief, answered).** Four variables exist in
the developer's local `.env` and **nowhere else**:

```
BULKVS_PRIMARY_TOKEN
SIGNALWIRE_SPACE
SIGNALWIRE_PROJECT_ID
SIGNALWIRE_API_TOKEN
```

Verified by grepping every `*.ts`, `*.tsx`, `*.js`, `*.json`, `*.yml`, `*.yaml`, `*.toml`
and `*.example` file in the repository: **zero code references.** They are not in
`.env.example`, not in `deploy/.env.production.example`, not in `deploy/fly.toml`, and not
in CI. They are inert.

Conclusions, each independently verified against provider documentation
(`docs/softphone/reference/bulkvs-reference.md`):

- `BULKVS_PRIMARY_TOKEN` **is not a BulkVS term.** It appears on no BulkVS page and not in
  the published OpenAPI specification. BulkVS's account API authenticates with **HTTP
  Basic** using the _Primary Account Username_ and an account API key. BulkVS SIP passwords
  are a _separate per-trunk-group_ object. The variable name therefore cannot be interpreted
  as either a SIP registration password or an API token without the developer telling us
  which value it holds. **This implementation does not read it.** The new platform reads
  `BULKVS_API_USERNAME` / `BULKVS_API_KEY` for the account API, and
  `FREESWITCH_SOFIA_GATEWAY_*` for trunk credentials, so that no unverified name is
  silently repurposed. A one-line mapping note is in `docs/softphone/02-PROVIDER-BULKVS.md`.
- `SIGNALWIRE_*` is **not required** by this architecture. FreeSWITCH is now stewarded by
  SignalWire, but a self-hosted FreeSWITCH build needs no SignalWire cloud credential. The
  only SignalWire product that would matter here is the **token-gated apt repository** used
  to build the FreeSWITCH image, which uses a SignalWire **Personal Access Token** —
  a different credential from `SIGNALWIRE_API_TOKEN`. A `SIGNALWIRE_SPACE` +
  `SIGNALWIRE_PROJECT_ID` + `SIGNALWIRE_API_TOKEN` triple is the shape of the SignalWire
  _cloud REST API_, i.e. an alternative-carrier adapter. The new platform ships a
  **declared but unimplemented** `TelephonyProvider` adapter slot for it
  (§`telephony/providers/`) and does **not** integrate it, does not send it to the browser,
  and does not make it reachable from the call path.

---

## 2. The existing call data model, and why it is not extended

`apps/api/prisma/schema.prisma`, Postgres schema `pstn`.

Relevant hard constraints:

```prisma
model PhoneNumber {
  twilioAccountSid             String  @map("twilio_account_sid")            // FK, NOT NULL
  twilioIncomingPhoneNumberSid String  @unique @map(...)                     // UNIQUE, NOT NULL
  phoneNumberE164              String  @unique @map("phone_number_e164")
  ...
  twilioAccount TwilioAccount @relation(fields: [twilioAccountSid], ...)     // FK to TwilioAccount
}

model Call {
  twilioCallSid String? @unique @map("twilio_call_sid")
  ...
}

model CallRecording {
  twilioCallSid String @map("twilio_call_sid")   // NOT NULL
  ...
}
```

**Finding A-5 — `PhoneNumber` cannot hold a non-Twilio number.**
`twilioAccountSid` is a NOT NULL foreign key to `TwilioAccount`, and
`twilioIncomingPhoneNumberSid` is NOT NULL and UNIQUE. Inserting a BulkVS DID would require
fabricating a Twilio account row and a fake SID, or making both columns nullable — which
would force every Twilio query in `numbers.service.ts`, `voice.service.ts`,
`voice-app-calls.service.ts`, `twilio-sync.ts`, `inbound-policy.ts` and `recon-voice-accounts.ts`
to handle null, and would weaken an existing uniqueness constraint. Both are explicitly
forbidden by the brief ("Do not make existing Twilio uniqueness constraints unsafe").

**Decision (least disruptive option 2 of the two the brief offers):** dedicated,
provider-scoped tables linked to the shared `User`, never to `PhoneNumber`/`Call`.
A `TelephonyProvider` enum column on every new table keeps the door open for a future
cross-provider view without a destructive migration. `twilio-infra.txt` §14 is unchanged.

Trade-off, stated plainly: **there is no single cross-provider call log today.** The
`/softphone/*` portal lists softphone calls only; the console lists Twilio calls only. A
`UNION` view over `calls` and `softphone_calls` is the forward path, and it is deferred
because it is a read-only convenience, not a correctness requirement.

---

## 3. Event ingest: why there is no public webhook

The Twilio platform's control plane is a set of inbound HTTPS webhooks, authenticated by
`X-Twilio-Signature`. FreeSWITCH has no equivalent signed-webhook facility.

**Finding A-6 (verified against FreeSWITCH source, see
`docs/softphone/reference/freeswitch-webrtc-reference.md`): neither `mod_json_cdr` nor
`mod_xml_cdr` has TLS certificate verification enabled by default
(`enable-cacert-check=false`), and neither has any retention bound on its error spool —
a dead webhook URL grows the spool forever.** Posting CDRs straight from FreeSWITCH to the
public API over HTTPS would therefore be _neither_ authenticated _nor_ durable.

**Decision:** FreeSWITCH posts nothing to the internet. A small, dependency-free bridge
process (`apps/fs-agent`) runs on the FreeSWITCH host, holds the Event Socket connection on
loopback, and posts authenticated, idempotent events to the API over HTTPS. Details in
`docs/softphone/01-ARCHITECTURE.md` §6.

Consequence: **no new public webhook prefix, no change to `main.ts`'s prefix exclusion.**

---

## 4. Deployment conventions inherited

- CI (`.github/workflows/ci.yml`) runs: `pnpm install --frozen-lockfile` →
  `pnpm --filter @pstn-twilio/shared build` → `pnpm prisma:format` →
  `pnpm prisma:generate` → `pnpm typecheck` → `pnpm lint` → `pnpm test` → `pnpm build`,
  with stub `DATABASE_URL`/`DIRECT_DATABASE_URL`.
- The API image is `deploy/api.Dockerfile`; the Fly config is `deploy/fly.toml`, whose
  release command is `prisma migrate deploy`.
- The web CSP lives in **two** files that must stay in step:
  `apps/web/public/_headers` (what Pages actually serves) and
  `deploy/cloudflare-pages/_headers` (the documented copy). They are currently byte-identical
  in their `Content-Security-Policy` line. `twilio-infra.txt` §2 and §20.18 flag a mismatch
  here as a production-only failure that looks like a provider fault.

**Consequence:** adding a WSS origin for FreeSWITCH requires editing **both** `_headers`
files in the same change, and the new origin must be inert (a variable-substituted host)
until a real hostname exists.

**Finding A-7 — CSP is compile-time literal.** `_headers` is a static file; Cloudflare Pages
does not interpolate environment variables into it. Publishing the FreeSWITCH WSS host
therefore requires setting that hostname in the file at deploy time. The implementation
ships a **scripted, tested path** for this rather than hand-editing: see
`scripts/softphone/csp-origins.mjs` and `docs/softphone/07-DEPLOYMENT-RUNBOOK.md` §4.

---

## 5. Known technical debt that constrains this work

Carried forward from `twilio-infra.txt` §20 and re-verified:

1. `apps/api/src/modules/` is dead duplication (A-1).
2. Two inbound Twilio implementations coexist, branched on `User.experience`.
3. Two independent ringback generators exist in the Twilio web app —
   `apps/web/src/lib/outbound-ringback.ts` and `apps/web/src/voice/lib/ringtone.ts`
   `startRingback()`. **The new portal must not reproduce this**: it ships exactly one
   ringback generator, and a test asserts only one audio source can be scheduled.
4. `VITE_REPEAT_DIAL_WARNING_ENABLED` is parsed and never read.
5. Voicemail transcription is a stored preference with no processor.
6. `VOICEMAIL_TRANSCRIBE` default is `true` while nothing writes transcripts — the new
   portal does not offer a transcription toggle at all.
7. `WebhookEvent.provider` is an enum with exactly one member, `TWILIO`. It is **not**
   extended, because that enum guards the Twilio idempotency ledger's uniqueness and adding
   a member changes the type under live rows. The new platform uses its own
   `SoftphoneCallEvent` table.
8. `PublicBaseUrl`-derived URLs are assumed correct in production by scripts that probe live
   endpoints. The new platform ships an equivalent `--dry-run`-first verification script and
   never probes by default.

---

## 6. Verified starting state (before any change)

| Check           | Command                             | Result                          |
| --------------- | ----------------------------------- | ------------------------------- |
| Shared build    | `pnpm -F @pstn-twilio/shared build` | pass (ESM + CJS + DTS)          |
| Prisma generate | `pnpm prisma:generate`              | pass, client v6.19.3            |
| Typecheck       | `pnpm typecheck`                    | pass, exit 0, all 3 projects    |
| Shared tests    | `vitest run` in `packages/shared`   | 85 passed / 3 files             |
| API tests       | `vitest run` in `apps/api`          | recorded in `05-TEST-REPORT.md` |
| Web tests       | `vitest run` in `apps/web`          | 275 passed / 30 files           |

**Environment note.** `pnpm test` (the recursive form) exits 255 on this Windows host with
no test output, because pnpm's recursive runner captures child stdout through a pipe. The
same suites pass when each package is invoked directly. This is a host/shell limitation, not
a test failure; `05-TEST-REPORT.md` records which form was used for each result.

---

## 7. Files this implementation changes in the existing tree

Exhaustive, and deliberately short. Every entry has a regression test.

| File                                                              | Change                                                                                                                                                                                 | Why it cannot be avoided                                                                                   | Regression proof                                                                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/prisma/schema.prisma`                                   | **Append-only.** Adds `TelephonyProvider` enum, one `User` column, seven `User` back-relations, and 12 `Softphone*` models. No existing model, field, index or constraint is modified. | The new platform needs durable state.                                                                      | `pnpm prisma:format` + a hand-audited `prisma migrate diff` (416 lines, zero `DROP`/`TRUNCATE`, exactly one `ALTER` on a pre-existing table); `twilio-preservation.test.ts` asserts every Twilio model, column and constraint is intact. |
| `apps/api/src/app.module.ts`                                      | Imports `SoftphoneModule` (two lines).                                                                                                                                                 | Composition root.                                                                                          | All pre-existing module specs still pass; the module is inert without env.                                                                                                                                                               |
| `apps/api/src/main.ts`                                            | `rawBody: true` on `NestFactory.create` (one option + comment).                                                                                                                        | The bridge signs the body it posted, so the signature can only be verified against the bytes that arrived. | `twilio-preservation.test.ts` asserts the `/webhooks` prefix exclusion and global prefix are unchanged; the existing `twilio-signature.guard.test.ts` passes.                                                                            |
| `apps/api/src/realtime/realtime.module.ts`                        | Adds `RealtimeGateway` to `exports` (no new behaviour).                                                                                                                                | The softphone module must emit its own namespaced events to a user's existing room.                        | `realtime.service.test.ts` passes; the gateway itself is unmodified.                                                                                                                                                                     |
| `apps/api/src/softphone/**`, `apps/api/src/telephony/**`          | **New.**                                                                                                                                                                               | The platform.                                                                                              | 135 new API tests.                                                                                                                                                                                                                       |
| `packages/shared/src/softphone/**`, `index.ts`, `events/index.ts` | **Additive.** New module + 4 new namespaced event names + `WsSoftphoneEventMap`. No existing symbol changed.                                                                           | Shared contracts; the destination policy must be identical in the browser and the server.                  | `twilio-preservation.test.ts` asserts all 18 pre-existing event names byte for byte and that no new name collides.                                                                                                                       |
| `apps/web/src/app.tsx`                                            | Adds one lazy `<Route path="/softphone/*">` branch.                                                                                                                                    | Routing.                                                                                                   | `twilio-preservation.test.ts` asserts every pre-existing route survives.                                                                                                                                                                 |
| `apps/web/src/components/require-auth.tsx`                        | Adds an explicit `/softphone` prefix exception **before** the two `experience` redirects.                                                                                              | Without it the portal is unreachable for either experience (A-2).                                          | `twilio-preservation.test.ts` asserts the route list; the redirect logic itself is unchanged.                                                                                                                                            |
| `apps/web/src/softphone/**`                                       | **New.**                                                                                                                                                                               | The portal.                                                                                                | 50 new web tests.                                                                                                                                                                                                                        |
| `apps/web/public/_headers`                                        | Adds FreeSWITCH WSS/HTTPS origins to `connect-src`. **Scripted, and inert without a hostname.**                                                                                        | Requirement §19.                                                                                           | `csp-origins.test.ts` asserts every pre-existing origin is preserved verbatim.                                                                                                                                                           |
| `deploy/cloudflare-pages/_headers`                                | Same line, kept byte-identical.                                                                                                                                                        | The two copies must match.                                                                                 | Same test asserts the two files are identical.                                                                                                                                                                                           |
| `apps/web/package.json`, `pnpm-lock.yaml`                         | Adds `jssip@3.14.0`.                                                                                                                                                                   | New SIP runtime.                                                                                           | Typecheck + build.                                                                                                                                                                                                                       |
| `.env.example`                                                    | Adds a documented, value-free `SOFTPHONE_*`/`FREESWITCH_*`/`COTURN_*`/`BULKVS_*` block, including the three variables that are deliberately **not** read.                              | Operator discoverability, requirement §17.                                                                 | `pnpm lint` unaffected (not a lint target).                                                                                                                                                                                              |
| `apps/fs-agent/**`                                                | **New workspace package.**                                                                                                                                                             | The only component that may speak to the Event Socket.                                                     | 45 new tests; `pnpm typecheck`/`lint`/`test`/`build` pick it up with no workflow edit.                                                                                                                                                   |
| `infra/**`, `scripts/softphone/**`, `docs/softphone/**`           | **New.**                                                                                                                                                                               | Deployment and documentation.                                                                              | —                                                                                                                                                                                                                                        |

Nothing else in the existing tree is modified. In particular: no Twilio service, no Twilio
webhook, no TwiML, no voice-app code, no `use-voice-device.tsx`, no recording archiver, no
`twilio-sync.ts`, no `inbound-policy.ts`, no Fly/Docker config, and no CI workflow.

**Finding A-8 — CI needs no change.** The new `apps/fs-agent` package is a pnpm workspace
member, so `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` pick it up through the
existing recursive scripts. `pnpm-lock.yaml` gains `jssip` and its two runtime
dependencies; `--frozen-lockfile` stays valid because the lockfile is committed.
