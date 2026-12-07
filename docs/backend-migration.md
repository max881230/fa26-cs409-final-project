# Python to JavaScript backend handoff

The reference implementation is FastAPI and PostgreSQL at commit `8f7c3a5`.
The migration replaces the Python runtime with a JavaScript backend and keeps
the current React workflows, PostgreSQL data, and API behavior. Node.js with
Express and `pg` is the suggested implementation. The maintainer can confirm
the framework choice before starting the port.

Keep **Sign in with Google** for personal accounts and **Open demo** for
seeded workspaces. Both continue to use server sessions. Gmail and Google
Calendar remain separate, optional connections. A username/password flow is
outside the scope of this migration.

Port the [manual sync additions](#manual-sync-additions) alongside this baseline
when using the request-driven deployment mode.

## Establish the Python baseline

1. Run the [current local setup](../server/README.md#run-locally). Apply the SQL
   migrations, seed the demo catalog, build React, and start FastAPI. Verify
   that Open demo loads a populated Applications tab.
2. Run `npm test`, `npm run build`, and the
   [Python checks with TEST_DATABASE_URL set](../server/README.md#checks).
   Use a local test database. The PostgreSQL suites create isolated schemas.
3. Run the [offline email harness](../server/recruiting-email-harness.md).
   Keep the [shared email cases](../tests/fixtures/email-update-cases.json)
   and [model fixtures](../tests/fixtures/recruiting-email-model.json) as
   inputs to the Node tests. Capture representative response bodies from
   the synthetic demo if an API field is unclear.

## Port in this order

| Step | Python reference | First working result |
| --- | --- | --- |
| 1. Server and database | [main.py](../server/main.py), [db.py](../server/db.py), [cli.py](../server/cli.py), [migrations](../server/migrations/) | Serve the built React app and JSON API on the same origin. Apply existing migrations and seed a disposable PostgreSQL environment. |
| 2. Sessions and workspace | [auth.py](../server/auth.py), [workspace.py](../server/workspace.py), [demo.py](../server/demo.py), [models.py](../server/models.py) | Open demo, reload, track and edit roles, remove a role, reset the demo, and sign out. Port Google sign-in and verify separate personal workspaces. |
| 3. Review and discovery | [email_updates.py](../server/email_updates.py), [discovery.py](../server/discovery.py), [email contract](../shared/email-update-contract.md) | Decide seeded suggestions, edit schedules, resolve matches, and refresh and rank the job catalog. |
| 4. Google and model workers | [google_connections.py](../server/google_connections.py), [google_providers.py](../server/google_providers.py), [google_sync.py](../server/google_sync.py), [recruiting_email.py](../server/recruiting_email.py), [recruiting_model.py](../server/recruiting_model.py) | Connect providers, import mail, extract and review suggestions, export events, and recover after a retry or restart. |
| 5. Cutover | [Client API helper](../client/src/lib/api.js), [Vite config](../client/vite.config.js), [setup guide](../server/README.md) | Run the acceptance checks on Node and update the package scripts, startup commands, and deployment instructions. |

## API compatibility

The paths below are relative to `/api`. Use the FastAPI `/docs` page and
the existing tests to resolve payload details and error cases.

| Area | Routes | What the client depends on |
| --- | --- | --- |
| Session | `GET /session`, `POST /auth/demo`, `POST /auth/sign-out`, `GET /auth/google`, `GET /auth/google/callback` | `user` with `id`, `name`, and `demo` when signed in, `googleEnabled` from session lookup, cookie-based access, and sign-in redirects. |
| Workspace | `GET /workspace`, `POST /demo/reset` | `apps`, `events`, `updates`, `jobs`, `preferences`, `skippedJobIds`, and `listingsRefreshedAt`. Reset is scoped to the current demo account. |
| Applications | `GET /applications`, `GET /applications/{id}`, `PATCH /applications/{id}`, `DELETE /applications/{id}` | Opaque IDs, scoped reads and writes, and the existing stage, notes, and event shapes. |
| Discover | `PUT /tracker/listings/{id}`, `PUT /skips/{id}`, `PUT /preferences` | Save/Apply, Skip/Restore, and the stored ranking preferences. |
| Email decisions | `POST /email-updates`, `POST /email-updates/{id}/decision`, `GET /email-updates/{id}/source` | The shared suggestion/decision contract, stable IDs, and account-scoped source messages. Source retrieval is for Google accounts. |
| Integration controls | `GET /integrations`, `PUT /integrations/gmail`, `DELETE /integrations/{service}`, `POST /integrations/retry` | Connection status, auto-confirm, queued event count, provider errors, disconnect, and retry. |
| Integration consent | `GET /auth/google/connect/{service}`, `GET /auth/google/connect/{service}/callback` | Separate redirects for `gmail` and `calendar` with the existing success and failure query parameters. |

Preserve camelCase fields, nullable values, empty `204` responses, and the
JSON `detail` error format. In particular, the review UI relies on
`409` conflicts when an application already exists. Protected routes return
`401` for a missing or expired session. Preserve the API's origin check for
mutations and its `Cache-Control: no-store` behavior. Keep the browser origin,
cookie behavior, and callback paths aligned with `APP_ORIGIN`. The Vite proxy
currently forwards `/api` to port 8000.

Port request validation from [models.py](../server/models.py), including
unknown fields, enums, lengths, IDs, and the two schedule shapes. A date-only
deadline stays a `YYYY-MM-DD` string. A timed event carries `startsAt` and
`timeZone`, and the timestamp offset must agree with the IANA zone. Include
daylight-saving transitions, invalid dates, and ambiguous times in parity
checks.

## Manual sync additions

The server accepts `SYNC_MODE=automatic` (default) or `manual`. In manual mode
the server skips scheduled work and the client skips polling. Preserve these
additions when porting to Node.

| API | Contract |
| --- | --- |
| `GET /api/workspace` | Adds `syncMode` so the client can choose how to refresh. |
| `GET /api/integrations` | Adds `gmailLastSyncedAt`, a nullable timestamp, and `gmailPending`, the queued message count. |
| `POST /api/integrations/gmail/sync` | Runs one request-driven batch for the authenticated Google account with Gmail connected. Returns `204` on completion of the attempt and `409` if another sync holds the account lock or Gmail needs to be connected. Provider errors are reported in integration status. |
| `POST /api/integrations/retry` | In manual mode, attempts only the caller's Calendar export queue and returns `204`, or `409` when a sync holds the account lock. Automatic mode still wakes the worker. |
| `POST /api/listings/refresh` | Checks the shared catalog's 24-hour window for a signed-in Google account. Returns `204` on refresh or reuse and `503` on a fetch failure while retaining the previous snapshot. |

Apply [migration 005](../server/migrations/005_gmail_sync_timestamp.sql).
Reuse the cursor, account lock, and durable queue for request-triggered work.
Attempt Calendar export only after the review transaction commits. Use the
[manual integration tests](../tests/test_google_integrations.py) to verify
account scoping, inbox replay, retry, and refresh behavior.

## Data and concurrency

- Keep the existing SQL migrations and the `schema_migrations` history.
  Apply changes with a new migration when needed. Preserve IDs, account
  ownership, unique keys, JSON shapes, and foreign keys.
- Resolve the account from the server session on each protected request.
  Preserve the opaque `cs409_session` cookie, hashed session tokens, expiry,
  sign-out invalidation, and HTTPS cookie settings. The separate `cs409_demo`
  cookie lets a browser reopen its seeded account.
- Use a single checked-out database connection for each transaction. Preserve
  the current account lock or equivalent serialization for decisions and
  competing workspace writes. A decision commits its review state, stage,
  activity history, optional event, and Calendar queue entry together. Repeated
  or concurrent decisions return the first committed result.
- Removing an application cascades to its local events and pending Calendar
  queue rows and clears affected pending review matches. Keep those changes
  in the same transaction. Preserve the current scope of deletion, which
  covers the local workspace.
- Persist the Gmail cursor and discovered message IDs together. Process
  queued messages in receipt order and retain the behavior for replay, expired
  cursors, provider failures, LinkedIn job-alert filtering, and ambiguous
  matches. Auto-confirm is opt-in and uses the same decision transaction.
- Keep Calendar event IDs and revisions stable across retries and reschedules.
  Preserve the provider event ID so retries can recover when an insert
  succeeds but the response is lost. Keep worker locks or equivalent
  coordination before running concurrent processes.
- Commit both job feed snapshots and the successful refresh timestamp
  together. On an error, keep serving the prior successful snapshot.

## Google authorization and cutover

Use the existing [Google configuration](../server/README.md#google-sign-in),
including the separate [Gmail and Calendar callbacks](../server/README.md#recruiting-inbox-and-google-calendar).
Preserve validated OpenID identity, state, nonce, PKCE, and the check that the
connection's Google subject matches the signed-in account. The model should
continue to receive only the fields needed for recruitment extraction, with
untrusted email content validated before any workspace write.

Existing Google refresh tokens are Fernet-encrypted using a key derived from
`OAUTH_SESSION_SECRET`. Decide whether to support the existing format, migrate
the stored tokens, or have users reconnect. Test the selected path on a
disposable environment. Ordinary app sessions and in-flight OAuth state have
separate lifecycles. Plan to restart in-flight consent flows at cutover.

Run the Node implementation against a separate test database or a sanitized
copy with synthetic provider credentials. Before switching the shared
deployment, capture a database backup and record the Python startup command
and commit. Switch one runtime at a time so both worker sets cannot process
the same live queues during the transition. Confirm that rollback can use
the database after the switch. If the port changes a schema or token format,
test rollback compatibility or document how the data and connections will be
restored.

## Acceptance checks

| Check | Passing result |
| --- | --- |
| Demo and tracker | Open demo, browse, save and apply, edit notes and stage, remove an application, and reset. A second browser has its own demo workspace. |
| Sessions and ownership | Sign in with Google, reload, sign out, and check expiry handling. A separate test account sees its own records and cannot change data owned by the first account. |
| Review and date handling | Accept, ignore, correct a match, create an application from a suggestion, and resolve a duplicate application. Replay one decision and confirm that it produces one committed result. Compare the interview and date-only deadline in the UI and database. |
| Gmail and Calendar recovery | Replaying mail leaves one suggestion per message. A reschedule updates the same event, and retry after a simulated provider interruption adds no duplicate. Confirm imports resume after a restart. |
| Discover and operations | Refresh the catalog, verify preference ranking and skip/restore, simulate a feed failure, and verify the last good data remain available. Start the app from the documented commands and run build and test checks. |
| Live Google smoke test | With a permitted test account and a synthetic recruiting email, complete sign-in and the two consents. Confirm the imported suggestion and verify that the time and link reach Google Calendar, then check a reschedule. Record any provider check still pending. |

Use [workspace API tests](../tests/test_workspace_api.py) for authentication,
ownership, concurrent decisions, removals, demo reset, and listing refresh.
Use [provider integration tests](../tests/test_google_integrations.py) for
consent checks, replay, and retries with simulated providers. The
[offline extraction tests](../tests/test_recruiting_email.py) and
[JavaScript contract tests](../tests/email-update-contract.test.js) are
additional parity fixtures. A passing frontend suite alone does not exercise
the running backend.
