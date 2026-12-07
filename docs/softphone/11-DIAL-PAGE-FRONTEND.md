# Dial page — frontend contract and readiness

The Dial page is `/softphone/dial` (the portal's "Dial" tab). It places human-initiated outbound
calls from the browser over the FreeSWITCH + BulkVS line, using JsSIP 3.14 over WSS. It does not
touch the Twilio application: no file under `/voice`, the Twilio Voice SDK, tokens, TwiML or
webhooks changed (`apps/api/src/softphone/twilio-preservation.test.ts`, 16 tests, passes).

**This page is not production-ready.** It works against mocks; the call server, the
certificate and the carrier it depends on are not in place (see §6 and §7).

---

## 1. What the operator sees

| Area          | What it does                                                                                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Status header | Six live chips (SIP device, Registration, WebSocket, Microphone, Audio output, Call), the extension, when the credential renews, a Reconnect button, and the current problem in plain words. Owners and admins also get a "Technical detail" disclosure (HTTP status and route, never a secret). |
| Number entry  | Text field (type or paste), 12-key pad with letters, ⌫ and Clear, keyboard digits / `*` / `#` / `+` / Backspace / Enter. Holding 0 types `+`. The field keeps exactly what was typed; the line below says what will be dialled ("Will dial +1 (212) 555-0199 (US/Canada)") or why not.           |
| Call controls | Call, Cancel call (before answer), Hang up, Mute, Hold/Resume, keypad tones on a connected call, a timer from the moment SIP confirms the call, the outcome in words (busy, declined, no answer, …).                                                                                             |
| Audio devices | Microphone and speaker selects. The microphone switches mid-call without a new INVITE (`RTCRtpSender.replaceTrack`). The speaker select is disabled, with the reason, in browsers without `setSinkId` (Safari, Firefox).                                                                         |
| Recent calls  | Ten per page with "Show older calls", direction, number, date and time, duration, outcome and line. "Call back" fills the field only; the operator still presses Call.                                                                                                                           |
| Contacts      | For voice-experience accounts only (the only accounts the contacts API serves): search by name, company or number; "Use" fills the field only.                                                                                                                                                   |
| Notices       | The server's emergency-calling notice (not dismissible) and the NANPA-only dialling scope.                                                                                                                                                                                                       |

Nothing is dialled without a click on Call (or Enter in the dial field) by a signed-in operator.
There is no queue, list dialling, retry-on-failure or automatic callback.

## 2. How a call is placed

1. **Validate.** `checkDestination` (shared NANPA policy) runs on every keystroke. 911/933/N11,
   international and malformed numbers never reach the server.
2. **Gate.** Call is enabled only when `callBlockers()` is empty: bootstrap succeeded and is
   `ready`, the browser is online, the microphone is not blocked or missing, the device is
   **registered** (the stack's own `registered` event and `transport.isRegistered()`), an
   outbound number exists, no call is in progress, and the number is valid. The first blocker is
   shown under the button.
3. **Click.** A synchronous guard drops a second click. State → `preparing` ("Authorizing").
   Registration and the microphone are checked again.
4. **Authorize.** `POST /api/softphone/calls/prepare` (§4). The number is sent as typed; the
   server normalizes it and decides. If the operator cancels while this is in flight, no INVITE is
   sent.
5. **Signal.** JsSIP sends the INVITE to the server's `requestUri` with the chosen microphone.
   State → `calling`; a 18x → `ringing`; 2xx → `connecting`; ACK confirmed → `answered`
   ("Connected", timer starts). Nothing is shown as connected before that.
6. **Audio.** The far end's track is attached to a hidden `<audio>` element on the peer
   connection's `track` event. If the browser blocks autoplay, the call panel offers "Tap to hear
   the call".
7. **End.** Hang up sends BYE/CANCEL. If the server never confirms within 8 s, the call is
   released on this device and the notice says so. SIP failures are mapped to words (486 → busy,
   603 → declined, 404 → number does not exist, 480/408 → unavailable, connection error,
   RTP timeout, credential refused).

## 3. Status semantics — nothing turns green because a port is open

| Chip         | Green only when                                                                     | Otherwise                                                               |
| ------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| SIP device   | the SIP stack on this tab is started **and** its WebSocket is connected             | Disconnected — amber while retrying, red once it has given up           |
| Registration | the call server accepted a REGISTER from this tab                                   | Registering (amber), Failed (red, with the SIP reason), Unregistered    |
| WebSocket    | the SIP WebSocket is open                                                           | Connecting, Reconnecting (amber), Disconnected (red; also when offline) |
| Microphone   | `getUserMedia` succeeded                                                            | Permission required (amber), Blocked or Unavailable (red)               |
| Audio output | the browser can play audio (always the case; speaker choice depends on `setSinkId`) | Unavailable                                                             |
| Call         | the call is confirmed (`answered`)                                                  | Idle, Authorizing, Calling, Ringing, On hold, Ending, and the outcome   |

Rules are pure functions in `apps/web/src/softphone/lib/dial-readiness.ts`, tested in
`dial-readiness.test.ts`.

## 4. API contract consumed

All under `/api`, JWT bearer, `JwtAuthGuard` + `SoftphoneAccessGuard`. Error text shown to the
operator comes from `describeSoftphoneError()` (`lib/softphone-errors.ts`).

| When                                             | Request                                                                                    | Fields used from the response                                                                                                                       | Errors handled                                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Once per tab                                     | `GET /softphone/bootstrap`                                                                 | `ready`, `blockedBy[]`, `numbers[]`, `emergencyNotice`, `dialingScope`, `providerLabel`                                                             | route-missing 404 → "not available on the server yet", start-up stops, no credential is requested; 401 → sign in; 403 → server sentence; 429, 5xx, network → Reconnect |
| After the microphone is allowed                  | `POST /softphone/devices` `{id, name, platform, userAgent}`                                | none (errors ignored; the credential call reports the real failure)                                                                                 | —                                                                                                                                                                      |
| After enrollment; 5 min before expiry; Reconnect | `POST /softphone/devices/:id/credentials`                                                  | `username`, `password`, `realm`, `wssUrl`, `expiresAt`, `iceServers`, `registrationExpirySeconds`, `keepaliveSeconds`                               | 401, 403, 404 "Device not found.", 429 (endpoint is throttled 10/min), 5xx → message + Reconnect                                                                       |
| Call                                             | `POST /softphone/calls/prepare` `{phoneNumberId, destinationNumber, recordCall, deviceId}` | `requestUri` (INVITE target), `callerIdE164`, `destinationE164`                                                                                     | 400/422 and 404 "Number not found." → the server's sentence as the call outcome; 403; 409; 429; 5xx; network                                                           |
| Recent calls (only once bootstrap succeeded)     | `GET /softphone/calls?limit=10&cursor=`                                                    | `items[]` (`direction`, `status`, `fromE164`, `destinationE164`, `startedAt`, `durationSeconds`, `outcomeNotice`, `selectedCallerId`), `nextCursor` | error state with "Try again"; only network errors are retried automatically                                                                                            |
| Contacts (voice-experience accounts only)        | `GET /voice-app/contacts`                                                                  | `id`, `name`, `company`, `phones[{e164, label}]`, `starred`                                                                                         | not requested for console accounts (the route returns 403 to them)                                                                                                     |

**The SIP password** arrives only in the credential response. It is handed to the JsSIP UA and
held nowhere else: not in the store, local storage, session storage, the URL, the DOM or logs.
JsSIP's own debug output prints `password: NOT SHOWN`. The browser check (§5) searched all of
those for the test password and found it nowhere, including the SIP traffic, where only the digest
response travels.

### Realtime events (Socket.IO)

| Event                    | Payload                | Used for             |
| ------------------------ | ---------------------- | -------------------- |
| `softphone.call.updated` | `WsSoftphoneCallEvent` | refetch recent calls |
| `softphone.sync`         | `WsSoftphoneSyncEvent` | refetch recent calls |

Call state on the page is driven by SIP events only, never by these.

### SIP (JsSIP over WSS)

REGISTER with digest authentication, expiry `registrationExpirySeconds`; re-register on
`online`, `pageshow` and `visibilitychange`; reconnect with backoff; new credential 5 minutes
before expiry, deferred until the current call ends. INVITE to `requestUri`; DTMF as RFC 2833
telephone-events with SIP INFO as the fallback; hold via JsSIP re-INVITE; mute disables the
outgoing audio track. One SIP stack per tab (`initSoftphone` is idempotent); leaving the portal
releases it, after the call if one is in progress; closing the tab during a call asks first.

## 5. What was verified, and how

| Check                                                   | Result                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web` typecheck, lint                              | pass                                                                                                                                                                                                                                                                                                                                   |
| `apps/web` unit tests                                   | 39 files, 420 tests pass; 130 of them in `src/softphone` (mocked SIP sessions and API)                                                                                                                                                                                                                                                 |
| `apps/web` production build                             | **not run to completion on the development PC**: esbuild cannot delete its temp file there ("Access is denied", an environmental fault that predates this work). Cloudflare's Linux build is the reference.                                                                                                                            |
| `/softphone/dial` in Chromium, API answered by the test | loads; with bootstrap 404 (today's production state) it shows the "not available on the server yet" message, every SIP chip off, Call disabled. No horizontal scroll at 390 px.                                                                                                                                                        |
| Same, SIP WebSocket refused                             | SIP device Disconnected (retrying), WebSocket Reconnecting, Registration Unregistered/Failed, Call disabled with "This device is not registered with the call server."                                                                                                                                                                 |
| Same, against a **mocked** registrar in the page        | real JsSIP in real Chromium: REGISTER → 401 challenge → REGISTER with digest → 200 OK. Registration stayed amber while the socket was green and turned green only on the 200. INVITE to the authorized `requestUri` 0.6–0.8 s after the click, audio offer with telephone-event; 180 → Ringing; 486 → Busy, ACK sent, Call re-enabled. |

**Defect found by the browser check and fixed.** The JsSIP adapter terminated every session with
originator `local` in its `newRTCSession` handler. JsSIP raises that event, synchronously, for the
app's own `ua.call()` too, so every outbound call was cancelled before its INVITE left the browser
and the page stayed on "Calling". The handler now ignores the session `call()` is creating, and a
session JsSIP ended during creation is reported as a failure. Covered by
`lib/sip-transport.test.ts` (fails on the old handler).

Not verified anywhere: a REGISTER accepted by FreeSWITCH, an answered call, audio in either
direction, a call through BulkVS.

## 6. Missing contracts and blockers (checked 2026-12-07)

1. **The softphone API is not deployed.** `GET https://api.bestsoftphone.site/api/softphone/bootstrap`
   and `/api/softphone/calls` return 404 (route missing) while `/api/voice-app/contacts` returns
   401 and `/api/health` 200. Until the softphone module is deployed, the page says so and cannot
   start.
2. **The SIP WebSocket certificate is not trusted.** `https://2.31.210.157:7443/` fails TLS with
   `SEC_E_UNTRUSTED_ROOT`. Browsers refuse `wss://` to it. Needs a hostname with a publicly
   trusted certificate, returned as `wssUrl` by the credential endpoint
   (`10-PRODUCTION-READINESS-GATES.md` gate 3).
3. **FreeSWITCH cannot yet authenticate the server-issued credentials.** The XML directory →
   API path is in progress in other uncommitted work (gate 2), which this change did not touch.
4. **No carrier.** No BulkVS trunk is configured and the trusted-carriers ACL admits nothing
   (gates 9–10). A registered device still cannot reach the PSTN.
5. **Contacts for console accounts.** The only contacts route is `/voice-app/contacts`, limited
   to voice-experience accounts. A read-only `GET /api/softphone/contacts` (the caller's own
   `ContactDto[]`) would be needed to show contacts to console operators. The client does not
   call it; it hides the picker instead.
6. **Do-not-call / opt-out.** The softphone backend has no suppression check (`apps/api/src/softphone`
   has no DNC or opt-out logic). The page shows whatever refusal `calls/prepare` returns; a
   suppression list, if required for this line, belongs in `SoftphoneIntentsService.prepare`,
   answering 422 with a sentence.
7. **Codec order.** The credential response carries `codecPreferences` (`PCMU`, `OPUS`), but the
   browser's offer is Chromium's default order (opus, red, G722, PCMU, PCMA, CN, telephone-event).
   FreeSWITCH chooses from its own list; confirm the negotiated codec on the real server.
8. **ICE gathering has no cap in JsSIP.** The INVITE waits for gathering to complete. Host
   candidates alone took under a second; with TURN servers in `iceServers`, measure this against
   the real server before deciding whether to cap it.

## 7. Readiness — reported separately

| Area             | Status                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend         | **Functional against mocks.** All sections built, tested with mocked SIP and API, and rendered in Chromium against a mocked API and a mocked SIP registrar. |
| SIP registration | **Not verified.** Blocked by §6.1–6.3. Proven only against a mocked registrar.                                                                              |
| Media            | **Not verified.** No call has been answered with real SDP; no RTP has flowed. Remote-audio attachment is covered by unit tests only.                        |
| Carrier          | **Not ready.** No BulkVS trunk (§6.4). No PSTN call was attempted; none was authorized.                                                                     |

## 8. Verifying against the real server, once §6.1–6.3 are done

1. Sign in as an account with softphone access and open `/softphone/dial`. Expect every chip
   green except Call (Idle). Cross-check on FreeSWITCH: `sofia status profile internal reg`
   lists the `sp_…` user shown as the extension.
2. **Media without a carrier:** from `fs_cli`, `originate user/<sp_user> &echo()`. The page rings,
   Answer, speak, hear yourself; Mute silences the echo; Hold stops it; tones show in
   `Tones sent`.
3. **Carrier:** one call to a number you own, **only with explicit authorization**, after the
   BulkVS trunk is configured. Check ringing, answer, two-way audio, DTMF, hang-up from each side,
   and that the call appears in Recent calls with the right outcome and duration.

## 9. Files

Created:
`apps/web/src/softphone/components/{audio-devices,contact-picker,dial-pad,recent-calls,softphone-status}.tsx`,
`apps/web/src/softphone/lib/{dial-readiness,softphone-errors}.ts`,
`apps/web/src/softphone/test/fakes.ts`, and the tests
`hooks/softphone-runtime.test.tsx`, `lib/dial-readiness.test.ts`, `lib/sip-transport.test.ts`,
`pages/dialer.test.tsx`.

Changed:
`pages/dialer.tsx` (rewritten), `hooks/use-softphone-device.tsx` (separate socket and registration
axes, microphone and speaker selection, remote audio, recovery, cancel and hang-up handling,
idempotent start, release), `lib/sip-transport.ts` (remote stream, microphone choice and switch,
RFC 2833 DTMF, the `newRTCSession` fix), `lib/softphone-api.ts` (read-only contacts),
`softphone-app.tsx` (one start per tab, release on leave, unload warning, no second call panel on
Dial), `components/emergency-notice.tsx` (compact form, same text),
`hooks/use-softphone-device.test.tsx` (fake call gains `replaceMicrophone`).
