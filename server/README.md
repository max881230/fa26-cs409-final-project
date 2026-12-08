# Set up Job Application Helper

Express serves the workspace API and the built React app. PostgreSQL stores
sessions, workspaces, listings, and integration queues.

## Run locally

Run commands from the repository root. You need Node.js 22.12+, npm, and
PostgreSQL. The example uses Docker to run PostgreSQL 17 on loopback. If you
already have a database, set `DATABASE_URL` in the root `.env` and skip the Docker
command. The demo uses the defaults in [.env.example](../.env.example) and
requires no provider keys.

```sh
docker run -d --name cs409-postgres -p 127.0.0.1:55409:5432 \
  -e POSTGRES_USER=cs409 -e POSTGRES_PASSWORD=local-demo -e POSTGRES_DB=cs409 postgres:17-alpine
npm ci
npm --prefix server ci
npm run server:migrate
npm run server:seed-demo
npm run build
npm run server:start
```

Open the [local workspace](http://127.0.0.1:8000) and choose **Open demo**.
On subsequent runs, start the existing database with `docker start cs409-postgres`
if it was stopped, then run `npm run server:start`. After pulling changes,
rerun migrations and rebuild the client before starting Express. Run
`npm run server:seed-demo` to load updated sample listings while keeping each
demo workspace’s saved progress.

For a separate local checkout alongside an existing server, use a different
PostgreSQL instance or database. Set `DATABASE_URL`, an unused `PORT`, and the
matching browser-facing `APP_ORIGIN` before running the commands above.

For frontend development, run the API and Vite in separate terminals. Use the same browser origin throughout so cookies and Google redirects refer to the right workspace.

```sh
# Terminal 1, from the repository root
APP_ORIGIN=http://127.0.0.1:5173 npm run server:start
```

```sh
# Terminal 2, from the repository root
npm run dev
```

Open [the Vite workspace](http://127.0.0.1:5173). Vite proxies `/api` to
port 8000. To populate the personal-account catalog on demand, run
`npm run server:refresh-listings` while Postgres is running. The demo uses
its own seeded catalog.

## Google sign-in

Create a Google OAuth web client and copy `.env.example` to `.env`. Set
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `OAUTH_SESSION_SECRET`. Generate
the session secret with `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`.
Set `APP_ORIGIN` to the browser-facing origin and register that origin plus
`/api/auth/google/callback` as an authorized redirect URI. For the built app
served locally, use `http://127.0.0.1:8000/api/auth/google/callback`. For the
Vite setup, use `http://127.0.0.1:5173/api/auth/google/callback`. Set an HTTPS
origin outside loopback so the browser sends Secure session cookies.

Sign-in requests the `openid`, `email`, and `profile` scopes. Google
accounts are keyed by the validated `sub` claim. To restrict a pilot, set
`PILOT_GOOGLE_EMAILS` to a comma-separated list of addresses. Sign-in then
requires a verified Google email on that list and redirects other accounts
with a "not enrolled" message. Leave it empty to admit any account that Google
OAuth allows. Open demo is unaffected. Sign-in, Gmail, and
Calendar each validate the nonce from their own authorization request.
After replacing a running backend, restart any consent flow already in progress.
[Google OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect)

## Recruiting inbox and Google Calendar

Enable the Gmail and Google Calendar APIs in the Google Cloud project for the
OAuth client. Add these authorized redirect paths to the configured
`APP_ORIGIN` alongside the sign-in callback.

- `/api/auth/google/connect/gmail/callback`
- `/api/auth/google/connect/calendar/callback`

For an External app in Testing, add accounts that will connect Gmail or
Calendar under Google Auth Platform → Audience → Test users. The basic
`openid email profile` sign-in request is eligible for Google's test-user
exception. Gmail and Calendar are separate authorizations, and their test-mode
refresh tokens can expire after seven days.
[Google audience rules](https://support.google.com/cloud/answer/15549945)

After signing in, use **Connect Gmail** in Updates or **Connect Google Calendar**
in Calendar. Each connection must use the same Google identity as the app
session. Gmail requests `gmail.readonly`, and Calendar requests
`calendar.events.owned` to export app-managed events to the primary calendar.
The server encrypts refresh tokens using a key derived from
`OAUTH_SESSION_SECRET`. Reconnect after changing the secret.
[Google OAuth web-server documentation](https://developers.google.com/identity/protocols/oauth2/web-server)

Choose the model provider in the root `.env`. For OpenAI, set
`RECRUITING_PROVIDER=openai` and `OPENAI_API_KEY`. For NCSA Lumen, set
`RECRUITING_PROVIDER=lumen` and `LUMEN_API_KEY`. The default models are
`gpt-4.1-mini` and `qwen4-35b-a3b`, respectively. Set `RECRUITING_MODEL`
to use another model available to your account. For Lumen, check model access
in the Lumen dashboard and accept its model notice if prompted. Restart the
backend after changing `.env`.

The adapter sends likely recruiting email text to the selected provider and
validates the proposal before recording a pending suggestion. Review can correct
the application, stage, schedule, and original event. A reviewer can enter
a company and role to create an application while confirming a stage or new
event. Auto-confirm is opt-in for exact matches supported by the email and
a valid stage and schedule. Unmatched receipts can propose creating an
application and require review.
[OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) · [NCSA Lumen API](https://lumen.ncsa.illinois.edu/help/api)

The server scans up to 15 days of likely recruiting mail in the inbox at
first connection. It then checks Gmail history approximately once a minute.
If Gmail expires the history cursor, the scan uses the same 15-day window.
Queued IDs and processed source messages survive restarts. The Updates
view shows the source subject and body for review.
The importer skips clearly identified LinkedIn job alerts before extraction.
The model is instructed to skip other job recommendations and digests while
keeping direct recruiting messages about the recipient.
[Google Gmail sync documentation](https://developers.google.com/workspace/gmail/api/guides/sync)

Confirmed interviews and deadlines are queued with the tracker update.
Upgrading also queues previously confirmed events from Google accounts for
export when Calendar is connected.
Date-only deadlines are all-day events. Timed interviews use a 30-minute
calendar slot, and timed deadlines use a one-minute slot. Meeting and
assessment links appear on the calendar event. Reschedules update the
same event, and retries operate on the queue independently of the tracker.
Disconnecting a provider pauses that connection and retains recorded
suggestions and sync progress.
[Google Calendar event documentation](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)

## Discover feed

In automatic mode with Google sign-in configured, the server refreshes the
personal-account catalog on startup if it is due and every 24 hours while
it runs. It checks every five minutes for a due refresh and retries at the
next check after an error. Run `npm run server:refresh-listings` to refresh
on demand.

The importer reads active, visible software listings from the public
[SimplifyJobs new-grad board](https://github.com/SimplifyJobs/New-Grad-Positions)
and [Pitt CSC/Simplify internship board](https://github.com/SimplifyJobs/Summer2027-Internships).
Listings retain the source company, title, locations, and application URL.
Their source supplies the job type, New Grad or Intern. The importer uses
explicit work-arrangement labels and displays Unspecified when absent.

Both snapshots and the last successful refresh timestamp commit in a single
transaction. A failed refresh preserves the previous snapshot and timestamp.
Stable IDs include the board and its listing ID. Missing listings leave
Browse. Prior tracker records and skips retain their listing IDs.

Rankings sort by the number of saved preferences a listing meets. Location
matches are case-insensitive. Ties favor career level, then location, then
work arrangement, followed by company, role, and ID. Match labels reflect the
saved preferences. Perfect meets all, Great misses one, Good meets at least
one and misses more than one, and No match meets none. If the user leaves every
preference blank, Discover omits the labels. The demo uses the same ranking
with a separate synthetic catalog and a fixed sample refresh time.

## Manual sync mode

Set `SYNC_MODE=manual` in the server environment and apply the database
migrations before starting the app. The default is `automatic`. Manual mode
uses requests to trigger work and disables the scheduled workers and browser
polling. Use a direct PostgreSQL connection for `DATABASE_URL` when deploying
the sync worker. It holds a session-level advisory lock across database
transactions and provider requests.

- **Sync inbox** imports and processes a batch for the signed-in Google account
  using its saved Gmail cursor. Updates shows the last successful batch time and
  the number of messages still queued. Run another sync when messages remain or
  after a temporary failure.
- Confirming a suggestion with a calendar event saves the workspace first and
  attempts export after the transaction commits. Calendar shows pending events
  and offers **Retry sync** if export is incomplete. A Gmail sync also attempts
  Calendar export for work queued during auto-confirm.
- Opening Discover checks whether the shared catalog needs a refresh. A snapshot
  less than 24 hours old is reused. A failed fetch preserves the last good catalog.
- Open demo uses the same seeded data in either mode. Google and model
  credentials are needed for live pilot validation.

See the [migration handoff](../docs/backend-migration.md#manual-sync-additions)
for the request and response contracts.

## Checks

Run these commands from the repository root after installing dependencies.
Use a disposable PostgreSQL database for `TEST_DATABASE_URL`. The database
user must be able to create schemas.

```sh
npm test
npm run build
npm run server:harness
docker exec cs409-postgres createdb -U cs409 cs409_test
TEST_DATABASE_URL=postgresql://cs409:local-demo@127.0.0.1:55409/cs409_test npm run server:test
```

`npm run server:test` starts Express on loopback and creates an isolated
schema for each top-level test. The suite exercises the
[shared email cases](../tests/fixtures/email-update-cases.json), demo session
isolation, and PostgreSQL commit failure. Google authorization uses a local
key server and signed test tokens. Gmail and Calendar retries use real
PostgreSQL transactions and simulated providers. Discover tests exercise
refresh caching and feed failure with fixture listings. The suite requires
`TEST_DATABASE_URL` and runs without provider credentials. Create the
`cs409_test` database once, or use the URL of an existing test database.

For a live check, use a test Google account and a synthetic recruiting email.
Confirm its suggestion, verify the application and event in the workspace, and
compare the exported time and link in Google Calendar. Account setup and the
live check are separate from the credential-free demo and automated tests.
