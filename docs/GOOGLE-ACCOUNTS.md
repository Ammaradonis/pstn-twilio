# The two Google accounts

The app holds **two Google connections at once**, one per portal. Each has its own
OAuth client, because a Google refresh token only works with the client that
issued it.

| Portal    | Google account               | OAuth client                                                | What it does                                                                                            |
| --------- | ---------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `default` | ammar.webalchemist@gmail.com | `GOOGLE_CLOUD_CLIENT_ID` / `GOOGLE_CLOUD_CLIENT_SECRET`     | Martial-arts workbooks, U.S. Conquest, the UK sheet, their follow-up emails, Meta-ad outreach.          |
| `magenta` | aalkheder94@gmail.com        | `GOOGLE_MAGENTA_CLIENT_ID` / `GOOGLE_MAGENTA_CLIENT_SECRET` | The job portal (`/magenta`), the job-application workbook, the CV in its Drive, job-application emails. |

Both are shown on **Settings → Google Sheets & Gmail**, one row each, with
Connect / Reconnect / Disconnect. A connect is refused if the Google consent
screen returns an account other than the one that portal is reserved for
(`GOOGLE_CLOUD_ACCOUNT_EMAIL`, `GOOGLE_MAGENTA_ACCOUNT_EMAIL`), so a slip cannot
write one person's sheets with the other's token.

## Who decides which account a sheet uses

The **spreadsheet**, not the page.

- The job-application workbook (`JOB_PORTAL_SHEET_ID`) always goes through
  `magenta`. Every operation on it — status pushes, the Dial list, the email
  finder, the Phone Hunter — uses that account whatever page asked.
- Everything else starts on `default`.
- If that account cannot open the file (Google answers 403 or 404), the request is
  retried once with the other account, and the spreadsheet is remembered. A
  workbook shared with only the second mailbox therefore works without anyone
  choosing an account by hand.
- If neither account can open it, the user sees:

  > This Google account cannot access the selected spreadsheet. Please choose
  > another sheet on the Dial page.

  instead of Google's "The caller does not have permission".

The Drive list and the tab list are per account, so the picker asks for a portal
(`GET /api/sheets/spreadsheets?portal=magenta`): the `/magenta` pages list the job
portal's drive, every other Dial page the martial-arts one. The picker keeps its
remembered tab per portal (`pstn-twilio.sheets.magenta.*`), so a job-portal tab is
not the console's tab.

Email follows the same rule: a follow-up leaves from the account that owns the
push's workbook, and the CV is always exported from the job portal's Drive. So
job applications come from `aalkheder94@gmail.com` and everything else from
`ammar.webalchemist@gmail.com`.

## Database

`google_sheets_connections` has a `portal` column (`default` | `magenta`) and a
unique index on `(user_id, portal)` instead of `(user_id)`. Two rows per user is
normal; that is the whole point.

Migration: `apps/api/prisma/migrations/20261211130000_google_connection_portal`.
It moves the single row that existed before — the one holding
`aalkheder94@gmail.com` — to `magenta`, and leaves any other row on `default`.

## Jobs that can no longer reach their sheet

A finder job writes its results back to the workbook it was started on. When that
workbook stops opening (the token was revoked, the file was unshared, the account
was disconnected), the write is not retried forever: the job is set to
`CANCELLED` with a `note` saying why, and the Dial page shows that note with a
Resume button. The researched rows are kept, so reselecting the tab after
reconnecting continues where it stopped instead of starting over.

## Deploying a change to this

1. Deploy the code and the migration together (`prisma migrate deploy`). The API
   keeps working with one connection until the second is added.
2. Reconnect **Martial Arts** (`ammar.webalchemist@gmail.com`). Its token was the
   one that got overwritten, so it cannot work until it is granted again.
3. Reconnect **Job Portal** (`aalkheder94@gmail.com`) if its token does not
   refresh (the Settings row says so, or a send fails with "Reconnect the Job
   Portal account").
4. Both rows show ✓ at the same time. Nothing has to be switched over.
5. A cancelled finder job keeps its note and its Resume button; press Resume (or
   start the tab again) once both accounts are back.

Environment: each portal needs its own client pair
(`GOOGLE_CLOUD_CLIENT_ID`/`_SECRET`, `GOOGLE_MAGENTA_CLIENT_ID`/`_SECRET`), and
both clients must have the same redirect URI registered
(`<api base url>/webhooks/google-sheets/oauth/callback`).
`GOOGLE_CLOUD_ACCOUNT_EMAIL` / `GOOGLE_MAGENTA_ACCOUNT_EMAIL` are optional
guards: when set, a connect that picked a different Google account is refused
instead of writing the wrong person's sheets.
