# /magenta — the eSIM softphone page

Calls from `https://bestsoftphone.site/magenta` leave through the **Magenta (T-Mobile
Austria) eSIM in the owner's iPhone**, on the owner's own number, inside the flat rate
the contract already pays for. No second SIM, no SIP provider, no per-minute charge and
no server-side registration: an eSIM cannot be copied out of a phone, so the phone
itself places the call.

The page is the shared Dial page — the same one Twilio, BulkVS, SignalWire, VoIP.ms and
Telnyx use — with two differences: `Call` opens a `tel:` link instead of starting a
WebRTC call, and the call's length and answer are **estimates** the user confirms,
because the Phone app reports nothing back to a web page.

## What the page is

| Tab          | What it does                                                                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dial**     | The shared Dial workspace: sheet dialer with the big **Next**, the Google Sheet target pickers, outbound performance, Recall, paste-and-call, the same post-call status panel that writes the Sheet row. |
| **Contacts** | The rows of the selected sheet tab, searchable, each with a Dial button that opens it on the Dial page.                                                                                                  |
| **History**  | The calls this browser placed, with the estimate, the statuses and Dial-again.                                                                                                                           |
| **Settings** | The Magenta number, what a Call tap does on this device, the sheet target, and clearing the local history.                                                                                               |

## How a call works

1. `Call` (or the sheet dialer's **Next**, or Recall) resolves the number to E.164 for
   Austria — `0664 1234567` → `+436641234567`.
2. `launchTel` clicks a real `<a href="tel:+43…">`. iOS shows its “Call +43 …?” sheet and
   dials on the eSIM; on Windows, Phone Link takes it; on a Mac, “Calls from iPhone”.
3. The page opens a _session_: the number, the moment it was handed over, and a record in
   the browser log. A strip at the top counts the time and offers **Call finished** and
   **I didn't call**.
4. Coming back to the page ends the session (`visibilitychange`), so the length is the time
   away. On a PC the tab never leaves, so the strip's button is the end of the call.
5. `DialWorkspace` then shows the same post-call status panel as the Twilio page. Choosing
   a status writes the Sheet row _and_ closes the local record with the same status.
6. Recall, the “dialed before” warning and Outbound performance read the browser log.

## What it deliberately cannot do

- No audio in the browser, no mute, no hang-up, no hold — all of that lives in the Phone app.
- No recording: iPhone call recording is not offered in the EU, and Phone Link does not record.
- No automatic ringing/answered/busy states. The length is an estimate (≥ 8 s reads as
  answered, less as no answer) until a status says otherwise.
- One call at a time, and every call needs the user's own tap — which is also what keeps
  it ordinary use of a private line (§ 174 TKG 2021 still forbids cold sales calls into
  Austria; see `magenta-workaround.txt` at the repository root for the full analysis).
- Emergency calls: dial 112 in the phone app, not from this page.

## Data: what is stored, and where

Nothing new is stored on the server.

| localStorage key           | What it holds                                                             |
| -------------------------- | ------------------------------------------------------------------------- |
| `magenta.line`             | `{ e164, label }` — the number on the eSIM, typed once per browser        |
| `magenta.session`          | The call in flight, so a reload can close it                              |
| `magenta.calls`            | The call log (500 newest): destination, times, estimate, statuses         |
| `pstn-twilio.sheets.*`     | The spreadsheet + tab selection, **shared with every other Dial page**    |
| `magenta.post-call.panels` | The post-call panels, as on every Dial page (`<prefix>.post-call.panels`) |

The Magenta number is deliberately **not** in this repository, which is public. It is
entered once in **Settings** per browser, or pre-filled for a private build with
`VITE_MAGENTA_NUMBER` (empty in `.env.example`).

## Code map

```
apps/web/src/magenta/
  magenta-app.tsx              the /magenta/* shell: header, nav, routes, iPhone manifest
  pages/dial.tsx               DialWorkspace + the tel: phone adapter
  pages/contacts.tsx           the selected tab's rows, searchable
  pages/history.tsx            the local call log
  pages/settings.tsx           the number, the handoff, the sheet target
  hooks/use-magenta-phone.ts    session: dial → away → return → log, and status mapping
  lib/tel-link.ts              tel: URL, launch, device handoff detection
  lib/magenta-line.ts          the number: parse (Austria only), read, write
  lib/call-log.ts              the log, the status mapping, the DialHistory source shapes
  lib/sheets.ts                sheet target + the shared Outbound performance source
  components/call-strip.tsx    the live "in the phone app" strip
  components/line-readiness.tsx  stands in for "Device readiness"
```

Shared changes (additive, every other page unchanged):

- `packages/shared/src/phone.ts` — `DialingCountry` (`US` | `GB` | `AT`);
  `normalizeDialablePhoneNumber` reads the Austrian numbering plan the same way it read
  the UK one.
- `apps/web/src/lib/dial-country.ts` — the country of a line and every user-facing
  string that names a number format.
- `apps/web/src/components/dial-workspace.tsx` — `readinessPanel`, `deviceControlsHidden`,
  `connectionLabels`, `onCallStatuses`; the UK copy is now the GB/AT copy.
- `apps/web/src/components/post-call-status-panel.tsx` — `onStatusesChange`, so a line
  whose call happened outside the browser can close its own record with the chosen statuses.

## Verifying it

```bash
pnpm --filter @pstn-twilio/web test          # 100+ tests, the /magenta ones included
pnpm -F @pstn-twilio/shared build && pnpm -F @pstn-twilio/web build
```

The page needs a real device for the last step: on the iPhone, open
`https://bestsoftphone.site/magenta/dial`, set the number once, tap **Next**, and check
that the Phone app dials the row's number. On Windows, make Phone Link the default app
for `tel:` links first (Settings → Default apps → Phone Link → URL:Tel).
