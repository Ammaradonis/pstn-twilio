# WhatsApp DM sequences

Four DMs per call status, one file per status tag. The dashboard offers the
preview for each of them; the phone sends them in order, days apart.

## Format

```
STATUS: <the Status cell tag this copy is for, in words>

==============================
DM 1

<message>

==============================
DM 2

<message>
```

Four `DM` blocks, numbered 1 to 4. A line of five or more `=` separates them.
`apps/api/src/sheets/whatsapp-sequences.ts` reads this format, and a file with
anything but four DMs fails the API's tests at build time.

## Rules the tests enforce

- **No links.** No `http`, no `www.`, no bare domain. The demo phone number is
  the proof; a URL in a cold DM reads as a broadcast. `templateProblems()`
  reports one and the test fails.
- **No invented variables.** Only the names in `WHATSAPP_VARIABLES` are filled.
  An unknown `{{name}}` is a test failure, not a silent blank.
- **The four DMs stay short** — under 900 characters, and the copy is written to
  be read between classes.
- **A required fact is always there.** `{{school_name}}`, `{{category}}`,
  `{{called_number}}`, `{{my_number}}`, `{{call_time}}` and `{{demo_number}}` are
  always filled. `{{rating}}`, `{{review_count}}`, `{{programme}}`, the hours and
  `{{call_note}}` may be missing, and **a line that uses one is left out**, so
  never put a CTA on a line with one of them: give it its own line.

## The arc

1. **The observation.** What happened on the call, at what time, from which
   number — proof, not a claim — then the pain and one question.
2. **Their side of it.** The concrete story (the mom after dinner, the desk on
   the other line), personalised with a fact the system collected.
3. **The demo.** The phone number, the invitation to play a parent, and a request
   for the honest reaction.
4. **The close-out.** "Last one from me", the offer to stop, and one last
   question. No pitch.

Voice: the owner's own — plain sentences, no hype, no hedges, no emoji. See
`docs/WHATSAPP.md` for how `master.txt` shaped it.
