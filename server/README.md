# FastAPI backend

PostgreSQL migrations are in [migrations/](migrations/). From the repository
root, activate the Python environment from the [local setup](../README.md#run-locally)
and use these commands.

```sh
python -m server.cli migrate
python -m server.cli seed-demo
python -m server.cli refresh-listings
```

`migrate` applies each SQL migration once. `seed-demo` loads the synthetic
Discover catalog. Opening the demo first creates a separate account for that
browser and seeds its tracker, events, and email review inbox in one transaction.
`DATABASE_URL` can point to any local PostgreSQL database. Defaults for the
local setup are in [the environment example](../.env.example).

## Google sign-in

Create a Google OAuth web client and copy `.env.example` to `.env`. Set
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `OAUTH_SESSION_SECRET`. Generate
the session secret with `python -c 'import secrets; print(secrets.token_urlsafe(48))'`.
Set `APP_ORIGIN` to the browser-facing origin and register that origin plus
`/api/auth/google/callback` as an authorized redirect URI. For the built app
served locally, use `http://127.0.0.1:8000/api/auth/google/callback`. For the
Vite setup, use `http://127.0.0.1:5173/api/auth/google/callback`. Set an HTTPS
origin outside loopback so the browser sends Secure session cookies.

Sign-in requests the `openid`, `email`, and `profile` scopes. Google
accounts are keyed by the validated `sub` claim. Gmail and Calendar request
their scopes separately. [Google OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect)

## Recruiting inbox and Google Calendar

Enable the Gmail and Google Calendar APIs in the Google Cloud project for the
OAuth client. Add these authorized redirect paths to the configured
`APP_ORIGIN` alongside the sign-in callback.

- `/api/auth/google/connect/gmail/callback`
- `/api/auth/google/connect/calendar/callback`

When using a testing consent screen, add the Google account as a test user.
Sign in, then use **Connect Gmail** in Updates or **Connect Google Calendar**
in Calendar. Each connection validates that the selected Google account
matches the workspace. The inbox uses read-only Gmail access. Calendar uses
the owned-events scope and writes only app-managed events to the primary
calendar. The server encrypts refresh tokens with the configured
`OAUTH_SESSION_SECRET`. Reconnect after changing that secret.
[Google OAuth web-server documentation](https://developers.google.com/identity/protocols/oauth2/web-server)

Set `OPENAI_API_KEY` to enable Gmail extraction. The adapter sends likely
recruiting email text to OpenAI as data and validates its structured
response before recording a pending suggestion. Review can correct
the application, stage, schedule, and original event. Auto-confirm is
opt-in for exact matches supported by the email and a valid stage and
schedule. Unmatched receipts can propose creating an application and
require review.
[OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs)

The server scans up to 30 days of likely recruiting mail in the inbox at
first connection. It then checks Gmail history approximately once a minute.
If Gmail expires the history cursor, the scan uses the same 30-day window.
Queued IDs and processed source messages survive restarts. The Updates
view shows the source subject and body for review.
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

`refresh-listings` reads published software engineering roles from
Cloudflare's [public Greenhouse job board API](https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs).
Greenhouse provides the public read endpoint without authentication. The API
preserves provider title, location, and listing link. Career level and working
arrangement use explicit labels in the source. Unlabeled arrangements show
as Unspecified. [Greenhouse Job Board API documentation](https://docs.greenhouse.io/job-board.html)

Rankings add 4 points for the selected career level, 2 for a case-insensitive
location match, and 1 for the selected arrangement. Ties sort by company,
role, and ID. The same ranking applies to the demo catalog. A refresh keeps
the listing ID `greenhouse:cloudflare:<Greenhouse job ID>`. Missing listings
leave Browse. Existing tracker records and skips keep their IDs, including
when a listing reappears.

## Checks

```sh
node --test tests/email-update-contract.test.js
npm test
npm run build
TEST_DATABASE_URL=postgresql://cs409:local-demo@127.0.0.1:55409/cs409 \
  python -m unittest discover -s tests -p 'test_*.py' -v
```

Database checks create temporary schemas and run the
[shared email cases](../tests/fixtures/email-update-cases.json) through the
[API contract](../shared/email-update-contract.md). They also exercise review
corrections, concurrent receipt confirmation, signed-in workspace isolation,
listing refresh, and demo login. Google authorization parameters are checked
with local test metadata, and the callback tests use synthetic identity claims.
The integration suite also exercises Gmail replay and Calendar retry with real
PostgreSQL transactions and simulated provider responses.
