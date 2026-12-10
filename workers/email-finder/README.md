# Local email finder

Selecting a spreadsheet tab on any Dial page creates the output columns and
queues every named row without an existing email. The worker runs on this PC,
below normal CPU priority, with two rows at a time by default. Calls do not
depend on the worker.

## Discovery and ranking

- Read the supplied website and contact, about, instructor, team and policy
  pages. Render JavaScript pages when needed.
- Decode mailto, visible and obfuscated addresses, JSON-LD and Cloudflare email
  protection. A dedicated arithmetic email-reveal form can be answered without
  submitting a contact message.
- Search Google first when both its API key and Programmable Search Engine ID
  are configured. Otherwise use Brave. The user's `BEAVE_API_KEY` is a Brave
  key alias, sent only to Brave's documented endpoint.
- Rows with nothing to go on (no website, no Facebook/Instagram, nothing from a
  listing) are searched on free Google first, in headless Edge (or Chrome) with
  its own profile in `.cache/google-profile`, following
  `Google-search-engine-configuration-files/GOOGLE-FREE-SEARCH.txt`. That pass
  adds Google-only queries (free-mail addresses next to the name, the phone
  number on its own, owner mentions, the street) and reads any Facebook or
  Instagram profile it turns up. Brave keys are used only if it finds no
  address. Google no longer serves results without JavaScript, so the txt file's
  plain-HTTP recipe is only re-probed weekly. If a `cookies.txt` export is
  present, its google.com cookies (and nothing else in it) sign that browser in
  to the user's Google account, once per new export. Delete
  `.cache/google-profile` to sign it out.
- Free Google failures are told apart, because treating them alike used to hand
  the whole sheet to Brave:
  - Google blocked (CAPTCHA, "unusual traffic", 429) is never retried or solved.
    Free search pauses — 30 minutes, doubling to 8 hours — and Brave serves rows
    until it lifts.
  - A failure on this side (a slow page load, a browser shut down mid-query, an
    unrecognised layout) is retried once on a fresh browser and never pauses
    Google. If it still can't answer, the row is deferred and re-researched
    rather than charged to Brave, since these are exactly the rows the free pass
    exists for.
  - Google answering "no results" is an answer: the row is researched on Brave
    as normal.
- Each free search runs on its own Playwright driver, so the research browser's
  shutdown cannot abort a search mid-load. The driver is reference-counted, so
  lending it to another component never risks stopping it under a live page.
- Discover missing websites and business profiles using school name, street,
  town, phone and country. Cross-check discovered sites before trusting them.
- Read public Facebook/Instagram business profiles and Contact/About panels
  through a dedicated browser profile or an explicitly configured local CDP
  browser. Never open or close the user's calling tabs.
- Facebook and Instagram are read in a real Edge/Chrome (`.cache/social-profile`)
  signed in with the user's exported cookies, each export loaded once. iPhone
  pages are fully emulated (user agent, platform, touch screen, no desktop
  client hints). When Meta pushes back, that platform is left alone instead of
  retried: a login wall for 6 hours or until a new export, a security
  checkpoint for 12 hours (complete it in your own browser), a CAPTCHA for 30
  minutes doubling up to 8 hours. Nothing is solved automatically.
- Instagram is the backup whenever Facebook has no address, never a dead end.
  If no Instagram profile is known, the Facebook page's handle is tried there
  (used only if that profile names the school). Each profile gets 3 seconds to
  show a Contact/Email button; with none, it is refreshed once and given 3 more.
  Instagram's website has no Contact button for business profiles (only its
  app does), so the bio and every link the profile lists (website, link-in-bio,
  a linked Facebook page) are read next. JavaScript-only contact pages are
  rendered. `scripts/probe_instagram.py` runs this on real profiles.
- Every row missing a website, phone, Facebook or Instagram link starts with
  the school's Google Business Profile (free Google search by name, then name +
  address if the first panel isn't clearly this school). A panel is used only
  when the name matches and the phone or address matches the row. Its Profiles
  give the school's own Facebook/Instagram (and YouTube, X, LinkedIn, TikTok),
  its website is crawled when the sheet has none, and everything verified is
  written into the sheet's empty `websiteUrl`, `phoneNumber`, `facebookUrl`,
  `instagramUrl`, `twitterUrl`, `linkedinUrl` and `youtubeUrl` cells (never over
  a value already there).
- The user's Programmable Search Engine (`Google-search-engine-configuration-files`,
  ID in GOOGLE_SEARCH_ENGINE_ID) is searched through its public results page
  for the school's name and town. When it finds the school, the paid directory
  and federation searches are skipped: it covers those sites for free.
- The user's Samsung Galaxy A20e (USB debugging, adb from
  `%LOCALAPPDATA%\Android\platform-tools`) is the backup to the browser, not a
  replacement: when Facebook or Instagram block the browser, are paused, have
  used up the day's page loads, or the browser found no address, the profile is
  opened in the real app. The Instagram app has the Contact button the website
  lacks. The phone only reads the screen and taps the profile's own buttons;
  it never types or sends, and on a login screen it stops and leaves that app
  alone for 12 hours. On a security challenge — a checkpoint, a CAPTCHA, a
  two-factor prompt — it also takes the phone out of the worker's hands entirely
  (unless `EMAIL_FINDER_AMBIENT_STOP_LOOKUPS=off`), because a challenge is the
  loudest signal the account gets. A find made there says "on the Galaxy A20e"
  in its method and in the Dial page notification.
- Phone profile lookups wait for a second Contact-button read without pulling
  down to refresh. Reels gestures always swipe upward to advance; an already
  open Reels view is kept in place instead of relaunching Instagram.
  The UiAutomator2 reader reads the current screen during video playback,
  without waiting for idle or reusing a previous screen dump.
- Between lookups the phone watches Reels, so the account looks like what it is
  logged in as rather than like something that only ever opens profiles. The
  session scrolls with randomised gestures, watches each reel for a drawn
  log-normal time, and now and then — at rates drawn from a per-session mood,
  and bounded by per-hour and per-day caps — likes a reel with its Like button,
  follows the author, marks "Interested"/"Not interested", or taps to pause.
  Reels and lookups share a fair queue: a pending lookup gets the phone after
  one Reel, and a busy lookup queue cannot starve scrolling. Session breaks
  last only a few seconds and keep Instagram open. It never comments, messages,
  shares, saves or unfollows, and in the
  overflow menu — which also holds Report and Unfollow — it taps only an exact
  label it knows and presses Back otherwise. Every action that changes something
  is taken only after a freshly dumped screen confirms the button is there.
  Likes are verified through the selected button state, and Interested through
  Instagram's feedback message. Both the More menu and inline Interested
  buttons are supported; a dismissed menu does not trigger an extra Back.
  Sponsored Reels receive no engagement clicks. Following requires the exact
  inline Follow control and a verified result; author-name guesses and generic
  picture taps are not used. If Instagram opens a lead form or ad browser, the
  worker returns to the main activity without touching any form fields.
- Search every configured source group: general directories, country/style
  federations, association school registers, public tournament/team pages and
  owner references. Domains in the root `email-hunt.txt` are loaded at runtime.
  Private groups and membership databases are not harvested.
- Use spaCy's English NER, martial-arts honorific patterns and role proximity to
  distinguish named owners/head instructors, other staff and generic inboxes.
  A personal-looking Gmail address alone is not proof of ownership.
- Check syntax and DNS, including MX, null MX and RFC 5321 A/AAAA fallback.
  DNS timeouts defer research. This checks the domain, not whether an individual
  mailbox exists; no SMTP mailbox probing or SendGrid verification is used.

Writes include `email`, `emailType`, `emailSource`, `decisionMaker` and
`contactForm`. Existing addresses are preserved. Identity includes name, phone,
website and address, so ordinary sorting and duplicate rows are handled.
Changing identity fields during a run requires selecting the sheet again.

Search and page budgets are finite. No email or owner can be guaranteed.
Human verification/checkpoints are reported; the engine does not claim to
automatically solve arbitrary CAPTCHAs. Ordinary sessions, request spacing,
limited concurrency, caching and cooldowns reduce unnecessary challenges.

## Follow-up delivery

Sheet selection only researches contacts. Sending remains tied to the existing
post-call follow-up schedule and templates. If research is still running when a
call outcome is pushed, the follow-up waits for it.

When research finishes without an email but with a contact form, a due follow-up
is passed to this PC. The browser fills the real sender's name, email and caller
number, and places **subject + blank line + body** in the message field. Hosted
forms, Google Forms redirects, embedded forms and simple multi-step forms are
supported through their visible browser controls.

Unknown required choices, student/medical questions, consent, file uploads,
sign-in and human verification become manual review. No fabricated prospective
student answers are used. Optional unknown questions stay blank. Additional
truthful answers can be configured in ignored `form-answers.json` as
`{ "school.example": { "Exact field label": "Your answer" } }`.

Each form has a lease, then a one-use arm step immediately before Submit.
An explicit success message is required for SENT. An uncertain outcome is never
automatically submitted again. Review/cancel follow-ups in Settings → Google
Sheets & Gmail.

## Install and run

From this directory:

```powershell
.\setup-email-finder.ps1
.\install-autostart.ps1
.\start-email-finder.ps1
```

The API must include the `20261001180000_email_finder_recovery_and_forms`
migration and matching build. A pre-v2 API cannot supply research leases.

Settings load from process environment, then root `.env`, then root `env.txt`.
Credential values are never intentionally logged. Search API error URLs are
not logged, because Google puts its key in the query string.

| Setting                                                         | Purpose                                                                                                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EMAIL_FINDER_WORKER_TOKEN                                       | Shared secret with the API                                                                                                                                |
| EMAIL_FINDER_API_BASE                                           | API origin; defaults to PUBLIC_BASE_URL                                                                                                                   |
| GOOGLE_SEARCH_ENGINE_ID / GOOGLE_SEARCH_CX / GOOGLE_CSE_ID      | Programmable Search Engine ID for the free CSE results page; OAuth client ID is not this                                                                  |
| BEAVE_API_KEY / BRAVE_API_KEY                                   | Brave search keys, tried in order                                                                                                                         |
| VERTEX_AI_PROJECT / VERTEX_AI_DATA_STORE_ID                     | Optional paid Vertex AI Search fallback; off unless both are set                                                                                          |
| EMAIL_FINDER_GOOGLE_FREE                                        | Free Google before Brave: `bare` rows only (default), `all` rows, or `off`                                                                                |
| EMAIL_FINDER_GOOGLE_FREE_DAILY_LIMIT                            | Free Google searches a day, default 150, 6-15 seconds apart                                                                                               |
| EMAIL_FINDER_GOOGLE_COOKIES                                     | cookies.txt export that signs free Google in; default repo-root `cookies.txt`, `off` to disable                                                           |
| EMAIL_FINDER_FACEBOOK_COOKIES / EMAIL_FINDER_INSTAGRAM_COOKIES  | cookies.txt exports that sign the social browser in; default repo-root `www.facebook.com_cookies.txt` / `www.instagram.com_cookies.txt`, `off` to disable |
| EMAIL_FINDER_SOCIAL_DAILY_LIMIT                                 | Facebook and Instagram page loads a day, each, default 200, 12-25 seconds apart                                                                           |
| EMAIL_FINDER_GALAXY / EMAIL_FINDER_GALAXY_SERIAL                | Galaxy A20e backup on/off (default on when adb finds it) and its adb serial                                                                               |
| EMAIL_FINDER_GALAXY_DAILY_LIMIT                                 | Profiles looked up on the phone a day, default 150, 10-20 seconds apart                                                                                   |
| EMAIL_FINDER_AMBIENT                                            | Reels session on the phone between lookups, default on                                                                                                    |
| EMAIL_FINDER_AMBIENT_LIKE / \_FOLLOW / \_INTEREST / \_PAUSE     | Which engagement actions the session may take; each defaults on, set `off` to disable one                                                                 |
| EMAIL_FINDER_AMBIENT_LIKES_PER_HOUR / \_PER_DAY                 | Likes allowed, default 30 an hour and 180 a day                                                                                                           |
| EMAIL_FINDER_AMBIENT_FOLLOWS_PER_HOUR / \_PER_DAY               | Follows allowed, default 4 an hour and 25 a day                                                                                                           |
| EMAIL_FINDER_AMBIENT_INTERESTS_PER_HOUR / \_PER_DAY             | "Interested" / "Not interested" marks, default 12 an hour and 60 a day                                                                                    |
| EMAIL_FINDER_AMBIENT_GESTURES_PER_DAY / \_SLICES_PER_DAY        | Scroll gestures and phone slices a day, default 1500 and 180                                                                                              |
| EMAIL_FINDER_AMBIENT_INTEREST_POSITIVE_ODDS                     | Share of marks that are "Interested" rather than "Not interested", default 0.6                                                                            |
| EMAIL_FINDER_AMBIENT_QUIET_HOURS                                | Local hours to leave the phone alone, default `2-7`; `off` to allow all hours                                                                             |
| EMAIL_FINDER_AMBIENT_STOP_LOOKUPS / \_CHALLENGE_HOURS           | A challenge silences the whole phone, not just that app (default on), for 12 hours                                                                        |
| EMAIL_FINDER_CSE_DAILY_LIMIT                                    | Programmable Search Engine queries a day, default 200                                                                                                     |
| EMAIL_FINDER_BEAVE_DAILY_LIMIT / EMAIL_FINDER_BRAVE_DAILY_LIMIT | Per-key Brave ceilings, default 300 each; identical keys share a ceiling                                                                                  |
| EMAIL_FINDER_CONCURRENCY                                        | Parallel rows, default 2, maximum 4                                                                                                                       |
| EMAIL_FINDER_PER_HOST_DELAY                                     | Request spacing, default 1.5 seconds                                                                                                                      |
| EMAIL_FINDER_MAX_SITE_PAGES                                     | Per-school page budget, default 10                                                                                                                        |
| EMAIL_FINDER_ROW_TIMEOUT                                        | Time limit per row, default 900 seconds                                                                                                                   |
| EMAIL_FINDER_USE_BROWSER                                        | Set 0 to disable browser research and form delivery                                                                                                       |
| EMAIL_FINDER_BROWSER_CDP_URL                                    | Optional local browser debugging endpoint                                                                                                                 |
| EMAIL_FINDER_CHROME_PROFILE_PATH                                | Optional dedicated automation profile                                                                                                                     |
| EMAIL_FINDER_SENDER_NAME / EMAIL / PHONE / COMPANY / WEBSITE    | Optional truthful sender fields; use the EMAIL*FINDER_SENDER* prefix for each                                                                             |

The Custom Search JSON API is no longer part of the chain: Google closed it to
new customers and this project has no access to it, so every call returned
`403 This project does not have the access to Custom Search JSON API`. What
replaces it is the free path: the Programmable Search Engine's public results
page (the CSE path above) and free Google search. Brave carries the API traffic.
See [Brave's API reference](https://api-dashboard.search.brave.com/api-reference/web/search/get).

## Social session setup

The main Chrome profile cannot reliably be automated while Chrome is running.
A normal browser login is not automatically available to Playwright.
See [Playwright's profile restrictions](https://playwright.dev/python/docs/api/class-browsertype).

```powershell
# Attempts a headless login once using the local Facebook/Instagram credentials.
.venv\Scripts\python scripts\social_session.py

# Run this explicitly if a manual login/checkpoint is needed.
.venv\Scripts\python scripts\social_session.py --interactive
```

Close/stop the research worker before preparing its dedicated session. Session
cookies stay in the ignored local `.cache/browser-profile` folder. Do not share it.

## Facebook groups

A second Android worker lives beside this one: it turns every address in
"U.S. Conquest" and "The Official UK" into localized group searches, joins the
groups that score as owner-facing, and engages slowly (like, comment, thread
reply, follow, DM) through the two DeepSeek prompts in `prompts/`. It reuses
`android.Galaxy`, `ambient.Gesture` and `cache.Cache`; the comment gate and the
caps are its own. See [FB-GROUPS.md](FB-GROUPS.md) and
`python scripts/fb_groups.py --help`.

## Instagram DM outreach

`scripts/ig_dm.py` (root launcher `ig-dm.cmd`) messages the martial arts
schools whose Instagram URL is on a U.S. Conquest tab, starting with Texas, from
@matboss_online only. One message per school, ever: personal (owner's first
name, city, Google rating, what happened when the school was called from the
877 line), different for every school, and never with a link. 50 a day by the
Texas calendar, weekends included, 09:00 to 21:00 Central, in batches of 3 to 6.

Each send is verified step by step on the phone: the signed-in account (it
switches to @matboss_online through the app's account switcher and back, and
never signs in), the school's own thread, an empty thread, the exact text in the
box, and the message on screen after Send. A lead is marked before Send is
tapped, so nothing is sent twice. "Try again later", "action blocked" or a failed
send stops DMs for 24 h and Instagram lookups for 12 h; security and login
screens pause the phone as everywhere else. The scheduled task "BestSoftphone IG
DMs" (`install-ig-dm-autostart.ps1`) keeps `run --loop` going.

    ig-dm preview --n 8      the next messages, nothing touches the phone
    ig-dm probe              one lead up to the empty message box, sends nothing
    ig-dm report             counts, today's total, .cache/ig-dm-sent.csv
    ig-dm requeue held       after a misread screen (screens in .cache/ig-dm-screens)
    ig-dm sync --tab Oklahoma   add the next state's leads

## Profiles for the status cell

A third job mode runs beside the address hunt and the social enrichment:
`PROFILE` reads what each row's school publishes about itself — programmes,
instructors, the timetable, events, first-class offers, how long it has been
running — from its own site (home plus class/about/contact pages) and, only when
the site says nothing, from its Facebook or Instagram profile. It writes no sheet
column; the facts are stored per row and the Dial page's **Personalize** button
queues them for a tab. `email_finder/profile.py` does the reading (spaCy for the
people, patterns for the rest) and is deliberately strict: a fact is only reported
when the page says it, so a row with a vague site gets no profile rather than a
wrong one. The three sentences built from those facts, and the sentence bank they
come from, are described in [docs/status-sentences.md](../../docs/status-sentences.md).

## Phone Hunter: more numbers for a school

The sheet's `phoneNumber` column holds the one number Google's Business Profile
carries. `PHONE` is the job mode that hunts the school's other numbers — a
front desk, the owner's mobile, a second branch, a WhatsApp line — and the Dial
page's **Phone Hunter** switch queues a tab for it. The numbers go into the
tab's `morePhoneNumbers` column: at most **10 per cell**, comma-separated in
E.164 (`+15127190123`), appended after anything the cell already holds so a
hand-typed number or note is never lost. The column is created when a tab is
first hunted; the switch's "Add to every U.S. Conquest sheet" button writes the
header into every tab of the workbook that lacks it.

`email_finder/phones.py` does the hunting, cheapest and most reliable source
first:

1. the Google Business Profile panel;
2. the school's own site — `tel:` links and schema.org `telephone` fields on
   the home and contact/about/team pages (JavaScript-only pages are rendered);
3. its Facebook and Instagram profiles (logged-in read, rate-limited like the
   email hunt's);
4. free Google searches, then Brave (a credit each) — snippets quote a number
   straight out of a listing, and the pages themselves are read when the
   school's own site never mentioned it;
5. business listings, then the style federations and associations
   (`sources.py`): a member page lists the school's number.

Every candidate is normalised the way the API stores it and checked against the
numbers the row already has. A fax line (the label right before it), a
platform's support number, a repeated-digit placeholder, the reserved 555
exchange, or anything that isn't a whole number (a date, a ZIP+4, a price, a
long ID) is dropped rather than written. Numbers are scored by where they were
found and what surrounds them — the school's own tap-to-call link beats a search
snippet, a number beside "owner"/"head instructor" or one in the school's own
area code ranks higher, a footer number and a toll-free line rank lower. Rows
wait behind the address hunt and ahead of Deepen; a row whose cell is already
full is not queued.

## WhatsApp outreach on the phone

The Dial page's **WhatsApp** panel starts a run for the tab; the worker claims
one DM at a time and sends it from the phone's own WhatsApp through a
`https://wa.me/<digits>` link (digits only — wa.me refuses a `+`). Every row whose
Status cell names a chosen tag is messaged on its `phoneNumber` **and** on every
number in `morePhoneNumbers`, each with that tag's four-DM sequence: the email
sequence paraphrased into a chat, personalised from the row and from what the
finder learned about the school, and with no links in it at all.

`email_finder/android.py` (`Galaxy.whatsapp`) opens the link, taps the browser's
"Continue to chat" / the app chooser when they appear, falls back to
`whatsapp://send` if the link path cannot reach the chat, verifies the chat and
the typed text, taps Send, and confirms the message is in the thread. A reply
already in the thread ends that number's sequence; a rate limit, a ban notice or
a login screen pauses WhatsApp and is never retried through; an unreadable screen
is dumped to `.cache/whatsapp-screens` and reported as held.

`email_finder/whatsapp_runner.py` is the loop (`WhatsApp sender started` in the
log), and the API owns the limits the dashboard edits: DMs per day, per hour, the
gap, and the local sending window. Nothing sends while the run is paused or the
dashboard's **hold every send** is on.

The webhook details, the sequence format and the ban risk are in
[docs/WHATSAPP.md](../../docs/WHATSAPP.md).

```powershell
# Check the phone path before a run: opens the chat and sends nothing.
.venv\Scripts\python scripts\whatsapp_phone.py probe +15127190123
```

## Recovery, limits and evaluation

SQLite caches searches and pages, stores daily request reservations and keeps an
outbox of completed research/results awaiting API acknowledgment. The API
recovers unfinished sheet writes after restart, rejects stale leases and
reschedules transient DNS/search failures. Search allowance resets at UTC
midnight. Work paused in the Dial page stays paused.

```powershell
.venv\Scripts\python -m pytest -q tests
.venv\Scripts\python scripts\audit_samples.py
.venv\Scripts\python scripts\evaluate.py "..\..\Texas.csv" --rows 25 --seed 7
```

The audit chooses website, social-only and no-website rows from both supplied
CSVs. Results are in ignored `reports/request-audit.json`. Samples contain no
verified owner labels, so measured coverage is not a precision/accuracy score or
supervised model training. Browser submission tests use intercepted fixtures
and send no live messages.

Logs: `.cache/worker.log`. End only the `email_finder.worker` Python process to
stop; another instance is prevented with a process lock.

"Waiting for the email finder on your PC" on the Dial page means no heartbeat
reached the API in the last two minutes. The log then says which half failed:
`Cannot reach the API from this laptop (...)` is this PC's connection, while
`Claimed ...` / `Alive: connected ...` lines mean the laptop is fine. If the log
itself stops while the process is still listed, the event loop is blocked by a
synchronous call: the worker's watchdog names the call's stack in
`.cache/stall-traceback.txt` after two minutes and exits after ten so the
scheduled task starts a clean one (exit code 75). On 23 Oct those stalls were
Playwright's own reply handling while the PC ran at 100% and this process sat at
below-normal priority, so it now runs at normal priority.

Reset today's local lookup usage from PowerShell with `./reset-lookup-limits.ps1`.
It resets the UTC-day Google, CSE, Facebook, Instagram, phone and search-API
counters in one transaction, and records their previous values in
`.cache/lookup-reset-*.json`. It also works while the worker is running. Saved
sessions, cached results, security pauses, engagement counters and configured
daily ceilings stay intact. Provider-side quotas and credits are unaffected.

## Large-sample calibration

Collect a reproducible sample from each CSV, then calibrate against the saved
evidence. Collection reads public websites with per-host pacing, DNS validation
and bounded concurrency. It disables browser sessions and paid search and never
sends messages or submits forms. The input hashes and exact random sample are
saved in a manifest; each completed row is checkpointed for resuming.

```powershell
.venv\Scripts\python scripts\training_corpus.py --rows 1200 --seed 20261001 --pages 6 --concurrency 24
.venv\Scripts\python scripts\training_corpus.py --rows 1200 --seed 20261001 --pages 6 --concurrency 24 --retry-errors
.venv\Scripts\python scripts\tune.py reports\training-20261001 --apply
```

On a memory-constrained PC, use `--concurrency 16 --nlp-processes 1`.
`--resume-timeout 300 --retry-errors` allows slow rows more time while preserving
the original sample. Execution settings and retries are logged alongside the
corpus. CPU work runs below normal priority on Windows.

The sweep is entirely offline, including DNS. It uses the production scoring
implementation and frozen domain-validation results. Related phone numbers,
website domains and social profiles stay together across training, validation
and test splits. Training selects among 81 parameter sets; validation and final
holdout checks gate adoption without further parameter searches. Without improvement, existing
default weights are retained. `--apply` writes the validated runtime weights to
`email_finder/scoring-parameters.json`, loaded when an Engine is constructed.

These CSVs contain no verified email or owner labels. Calibration uses explicit
and corroborated website evidence as weak labels. Coverage and evidence scores
are **not email accuracy, ownership accuracy, or mailbox-deliverability scores**.
The experiment measures website-only discovery and frozen candidate ranking;
it does not measure the full browser/search workflow. Reports include every
sampled row, collection failures, per-country results and split assignments.
See [the October 2026 calibration results](CALIBRATION.md) for the completed run.

The workbook cleanup runs separately from the repository root:

```powershell
workers\email-finder\.venv\Scripts\python scripts\dedup_us_conquest.py --apply
```

It keeps the first normalised phone occurrence within each tab, supports both
`phoneNumber` and the legacy lead-export `number` header, and preserves blank
phones. Country codes and extensions remain distinct. Workbook metadata and
editable grid data for changed tabs are backed up locally before deletion;
every tab is read again and verified. OAuth credentials load from environment
or ignored `.cache/sheets-oauth.json`; no credentials belong in the script.
