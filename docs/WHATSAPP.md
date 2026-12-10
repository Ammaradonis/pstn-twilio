# WhatsApp outreach on the A20e

Cold WhatsApp DMs to martial arts schools, sent from the user's own WhatsApp on
the Samsung Galaxy A20e, started from the Dial page and paced by the dashboard's
own limits.

**The risk is real and the user accepts it.** WhatsApp's terms do not allow
bulk or automated messaging from a personal account, and an account that sends
enough cold DMs gets rate-limited or banned. Nothing here hides that: the limits
below exist so a run looks like a person working through a list, and the phone
stops at the first sign of pushback instead of retrying through it.

## The link is the mechanism

Every number becomes a click-to-chat link:

```
https://wa.me/<digits>
```

`wa.me` accepts **only** that form: international, digits alone, **no `+`**, no
spaces, no dashes, no leading trunk zero. A number typed into a sheet as
`(512) 719-0123` becomes `https://wa.me/15127190123`, and a UK
`020 4572 6501` becomes `https://wa.me/442045726501`. `waLink()` and
`whatsappLinkProblem()` in `packages/shared/src/whatsapp.ts` are the only
implementation; the API, the dashboard and the phone all use them, and the
Python mirror (`workers/email-finder/email_finder/phone_links.py`) is tested
against the same cases. A number that cannot be made international is reported
as "no usable number" instead of being sent into a void.

## What gets messaged

For every row of the chosen tab:

1. the Status cell is parsed (`parseStatusCell`), and the **first tag that has a
   WhatsApp sequence** picks the sequence — the same precedence the email
   follow-up uses;
2. every number on the row is queued: the `phoneNumber` cell **and** every
   number in the `morePhoneNumbers` cell. The same number twice is one chat;
3. each number becomes a _thread_ (one conversation) with its link and its four
   DMs.

Rows with a tag outside the run's selection, rows with no tag, rows with no
number, and numbers another row already holds are reported in the run's
coverage, so "nothing queued" always has a reason. A number two rows share (a
second listing, two locations on one line) is messaged **once**: one chat, one
sequence.

| Status tag                                        | Sequence file              |
| ------------------------------------------------- | -------------------------- |
| Rang out                                          | `rang-out.txt`             |
| Rang out but voicemail box hasn't been set up yet | `voicemail-not-set-up.txt` |
| Line is busy                                      | `line-busy.txt`            |
| Voicemail                                         | `voicemail.txt`            |
| Hung up on me                                     | `hung-up.txt`              |
| Not interested                                    | `not-interested.txt`       |
| Has an answering service                          | `answering-service.txt`    |
| Out-of-service number                             | `out-of-service.txt`       |
| Has a receptionist                                | `has-receptionist.txt`     |
| Has an AI                                         | `has-ai.txt`               |
| Voicemail is full                                 | `voicemail-full.txt`       |
| Stayed silent                                     | `stayed-silent.txt`        |

`Booked a demo` never gets a sequence: they already said yes to a demo.

## The sequences

`apps/api/templates/whatsapp/<key>.txt` — four DMs per tag, each the **email
sequence for that tag paraphrased into a chat**: same angle, same honesty,
shorter, and **no links at all**. The demo phone number is the proof; a URL in a
cold DM is what makes it read as a broadcast (and `templateProblems()` fails the
build's tests if a link ever creeps in).

The four steps follow a week: step 1 immediately, then **22 h, 70 h and 166 h**
after the first (never sooner than four hours after the previous one, even after
a retry).

The copy follows `master.txt`:

- **open with the specific observation** — "I rang you at 5:40pm on a Tuesday" —
  proof the call happened, not a claim;
- **name the real pain in the owner's language** — a parent who hits a ring-out
  or a beep dials the next school and is never seen again;
- **sell the outcome, not the technology** — the phone gets answered, the trial
  gets booked;
- **proof over promise** — the demo line, not a guarantee;
- **one question at the end** — the "then one thing" pattern that invites a real
  reply instead of a pitch;
- **no hype, no hedges, no manipulation** — the email voice, which is the user's
  own;
- **stop on a reply** — the phone reads the thread, and a message already there
  from them ends that number's sequence before the next step goes out.

Personalisation comes from what the system already collected:

| Variable                                                                 | Where it comes from                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `{{greeting}}`                                                           | the decision maker's first name, from the email finder (falls back to "Hey,") |
| `{{school_name}}`, `{{category}}`, `{{street}}`, `{{city}}`, `{{state}}` | the sheet row                                                                 |
| `{{rating}}`, `{{review_count}}`                                         | the sheet row                                                                 |
| `{{called_number}}`, `{{my_number}}`, `{{call_time}}`, `{{call_note}}`   | the Status cell the post-call push wrote                                      |
| `{{open_hours}}`, `{{hours_source}}`, `{{closed_times}}`, `{{opens_at}}` | the school's opening hours (`opening-hours.ts`)                               |
| `{{programme}}`                                                          | the worker's profile pass (programmes, else styles, else audiences)           |
| `{{demo_number}}`                                                        | the region's demo line: (667) 220-6726 US, 02045726501 UK                     |

`rating`, `review_count`, `programme`, the hours and `call_note` are optional: a
line that uses a fact the row does not have is left out, so no DM ever reads
"ask about ". The dashboard's preview shows every DM exactly as the phone will
send it, with the characters it costs and the facts the row lacks.

## The limits (the dashboard's own)

| Setting         | Default     | Meaning                                                        |
| --------------- | ----------- | -------------------------------------------------------------- |
| DMs per day     | 30          | verified sends per local day                                   |
| per hour        | 6           | a rolling hour                                                 |
| gap             | 90 s        | between two DMs; the runner adds up to a third                 |
| window          | 09:00–20:00 | local hours in the run's time zone (default `America/Chicago`) |
| hold every send | off         | stops every run at once without losing state                   |

The API owns the schedule: it counts what the phone actually verified, decides
whether a claim may send now, and tells the worker how long to wait and why
(`the gap between messages`, `today's limit`, `outside the sending window`, …).
The dashboard shows the same numbers, so what it says and what the phone does
cannot drift apart. Editing the limits changes a **running** run at its next
claim: the run row keeps the settings it started with as a record, but the pacing
always reads the user's current ones. **Hold every send** takes effect on the
click, without a Save.

**One run sends at a time.** Starting a tab's run pauses another tab's run for
the same user (`whatsapp_runs` is one row per tab, and the phone is one device).
Paused runs are resumed from their own tab's panel.

## On the phone

`Galaxy.whatsapp(link, text)` in `workers/email-finder/email_finder/android.py`:

1. opens the **link** (`am start -a android.intent.action.VIEW -d https://wa.me/…`);
2. taps only known controls on the way: WhatsApp itself in Android's chooser
   (matched by name), then "Just once" / the wa.me page's "Continue to chat";
3. if the link path cannot reach the chat, opens the same chat with
   `whatsapp://send?phone=<digits>` and records `via: "send scheme"` on the
   thread — the dashboard shows which path worked;
4. verifies the chat is the one the link named (a number the phone has saved
   under a contact name cannot be checked that way and is accepted, because the
   link opened it);
5. stops at a notice ("try again later", a rate limit, a ban) — pausing WhatsApp
   for the app-pause window — and never retries through it;
6. types only if the box is not already holding the exact text (`wa.me`
   prefills it), verifies the box holds the message, taps the **Send** button
   beside the composer, and verifies the message is in the thread and the box is
   empty;
7. reads their bubbles before a later step: a message on the left means they
   replied, and the sequence ends there. Only from step 2 on — the first DM may
   open a chat that already has old history.

Every unreadable screen is dumped to `.cache/whatsapp-screens` and reported as
**held**, never guessed at. The phone keeps its own daily counter and its own
pause, separate from the email finder's lookups (a WhatsApp block never stops
research, and a Facebook checkpoint never stops WhatsApp unless it is a
phone-wide security check).

Result statuses, which the dashboard shows per number:

| Status            | Meaning                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `SENT`            | the message was seen in the thread                                                                         |
| `SENT_UNVERIFIED` | Send was tapped, the message was not seen afterwards; the sequence stops                                   |
| `REPLIED`         | they had already written; no further steps                                                                 |
| `NOT_ON_WHATSAPP` | WhatsApp says the number is not on WhatsApp                                                                |
| `INVALID_NUMBER`  | WhatsApp says the number is invalid                                                                        |
| `HELD`            | the phone needs a look (locked, paused, an unreadable screen); retried in an hour, never spends an attempt |
| `FAILED`          | three attempts failed; a re-scan retries it                                                                |

## Running it

1. Connect the A20e over USB with debugging on, unlocked, with WhatsApp signed
   in, and `EMAIL_FINDER_GALAXY=1` plus `EMAIL_FINDER_WORKER_TOKEN` set.
2. Start the worker (`workers\email-finder\start-email-finder.ps1`); its log says
   `WhatsApp sender started`.
3. On the Dial page pick the spreadsheet and tab, open **WhatsApp**, choose the
   statuses to message, set the limits, and press **Start WhatsApp run**. The
   same button re-scans the tab (new rows, new numbers) without disturbing
   threads already in flight.
4. Watch it on the same panel: today's sends against the limit, the per-status
   totals, and the last activity with each `wa.me` link.

Before a real run, check the phone path with one number:

```powershell
.venv\Scripts\python scripts\whatsapp_phone.py probe +15127190123   # opens the chat, sends nothing
.venv\Scripts\python scripts\whatsapp_phone.py send  +15127190123 "test"
```

## Troubleshooting

- **"Waiting for the worker on your PC"** — no heartbeat in two minutes: the
  worker is not running, or `EMAIL_FINDER_WORKER_TOKEN` is unset, or the phone is
  not connected (the worker log says which).
- **"the chat did not open"** in a thread's note — see
  `.cache/whatsapp-screens` for the dump; usually the phone is locked, the
  browser is showing a chooser the reader did not recognise, or WhatsApp needs
  signing in.
- **Everything comes back `NOT_ON_WHATSAPP`** — check the number's country code
  in the sheet: a `morePhoneNumbers` cell typed by hand without one cannot be
  linked, and the dashboard shows "no link" for it.
- **Nothing sends at night** — the window is local to the run's time zone; edit
  it (or the zone) in the dashboard and save.
- **A thread says "needs a look"** — the phone could not finish that one; press
  **Retry** once you have looked, or leave it: it comes round again in an hour.
