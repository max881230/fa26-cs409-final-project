# Job Application Helper architecture

The React client reads and writes an account’s workspace through FastAPI. PostgreSQL holds the tracker and the work waiting on external providers. One server process can serve the built client, handle API requests, and run the integration worker. The demo exercises the same workspace API using a separate catalog and synthetic inbox.

The [backend migration handoff](backend-migration.md) uses this implementation
as the baseline for the JavaScript port. It lists the routes to preserve and
the acceptance checks for switching backends.

## Follow a request

| Entry point | Responsibility |
| --- | --- |
| [Client workspace](../client/src/app/Workspace.jsx) | Loads `GET /api/workspace` after sign-in and reloads it after a successful mutation. For Google users, Updates and Calendar poll every 15 seconds while open, and Discover polls every minute while open. |
| [Session handling](../server/auth.py) | Resolves an opaque HTTP-only session cookie to an account using a stored token hash. Google accounts use the validated Google subject. A separate browser cookie lets a returning demo visitor reopen their own seeded account. |
| [FastAPI routes](../server/main.py) | Validate inputs, resolve the account from the session, and issue tracker, preference, skip, and review operations. With the local server running, inspect request and response schemas in [FastAPI’s interactive API docs](http://127.0.0.1:8000/docs). |
| [Workspace operations](../server/workspace.py) | Read account-scoped applications and events, save a snapshot of a tracked listing, and assemble the ranked feed and inbox. Saving a tracked listing again preserves its progress. |
| [Google connections](../server/google_connections.py) | Handle separate Gmail and Calendar consents, match the Google identity to the workspace, and expose connection state and retry controls. Refresh tokens are encrypted on the server. |

## Sign-in and workspace access

**Sign in with Google** uses OpenID Connect to identify the user. **Open demo**
creates or reopens a seeded workspace tied to that browser's demo cookie.
Both routes issue the same kind of server-side session. The client reads
`GET /api/session`, and protected routes look up the session and scope data
access to its account. Sign-out removes the server session.

The Google sign-in consent requests identity scopes only. Connecting Gmail or
Calendar requires a separate grant from the same Google account. The demo uses
sample data and serves no live integration controls. See the
[Google setup guide](../server/README.md#google-sign-in).

## Where data lives

| Tables | What a maintainer should know |
| --- | --- |
| `accounts`, `sessions` | Account preferences live on the account row. Session tokens expire. Sign-out removes the session while retaining workspace records. |
| `listings`, `skips` | Listing IDs are stable across catalog refreshes. Missing listings become inactive. The skip key pairs the account with the listing, so a reappearing role keeps its previous visibility. |
| `applications`, `events` | Applications hold the stage, notes, listing snapshot, and history. An event references an application within the same account. Timed events carry an offset and IANA time zone. Date-only deadlines store a calendar date. |
| `email_updates`, `gmail_messages` | A suggestion stores the proposal and eventual decision. Imported Gmail messages have a per-account message ID and processing flag. Retained source text is available from the review screen. |
| `google_integrations`, `calendar_sync` | Each account has separate provider credentials, a Gmail history cursor, and sync status. Calendar rows track the local event ID, external ID, desired revision, and last exported revision. |

The migration runner applies SQL files in filename order and records each filename in `schema_migrations`. Add a migration when changing an existing installation. [Workspace schema](../server/migrations/001_workspace.sql) · [Integration schema](../server/migrations/002_google_integrations.sql) · [Migration runner](../server/db.py)

## How a message becomes a calendar event

1. **Discover mail.** In automatic mode with Google configured, FastAPI starts an in-process worker. It wakes on a connection or sync request and otherwise checks about once a minute while the server runs. An initial Gmail scan looks back 15 days. Later scans use the saved history cursor. The worker persists discovered message IDs and the new cursor together, so a restart can resume queued work. A PostgreSQL advisory lock coordinates sync per account. [Sync worker](../server/google_sync.py)
2. **Extract and match.** The worker filters candidate messages, then sends the sender, subject, receipt time, and up to 16,000 body characters to the configured OpenAI or NCSA Lumen model. The model returns a structured proposal. Application code validates it and resolves application and event IDs within the user’s workspace. An unclear match goes to review. A replay with the same account, mailbox, and message ID returns the existing suggestion. [Model adapter](../server/recruiting_model.py) · [Matching logic](../server/recruiting_email.py)
3. **Apply the decision.** Reviewers can correct the application, stage, schedule, or replacement event. Accepting saves the decision, stage history, any event change, and its Calendar queue entry in one transaction. Ignoring records the decision alone. The first terminal decision wins. Opt-in auto-confirm uses the same decision path and requires an existing match supported by the email, an allowed stage transition, and a resolved schedule and target where applicable. [Request and decision contract](../shared/email-update-contract.md) · [Decision implementation](../server/email_updates.py)
4. **Export the event.** With Calendar connected, the worker writes to the account’s primary calendar. A stable Google event ID lets it recover when an insert succeeds but the response is lost. Rescheduling increments the revision on the same local event. A failed export leaves that revision pending for another attempt, independently of the accepted tracker change. [Google provider adapters](../server/google_providers.py)

## Discover and demo data

In automatic mode with Google sign-in configured, an in-process worker checks when the SimplifyJobs new-grad and Pitt CSC internship feeds were last refreshed. It imports both snapshots into PostgreSQL if 24 hours have elapsed. An advisory lock coordinates refreshes. The catalog and last successful refresh time commit together. The server ranks active listings by the account’s saved preferences, then the client applies search, filters, and pagination. Demo accounts use the same ranking with a separate seeded catalog, an illustrative refresh timestamp, and a fixed November 2026 calendar. [Listing import and ranking](../server/discovery.py) · [Demo profile and fixtures](../server/demo.py) · [Refresh command](../server/README.md#discover-feed)

## Manual sync

With `SYNC_MODE=manual`, the client opens Discover with a refresh request and
checks integration status once when entering Updates or Calendar. It reloads
data after a user action. The server runs Gmail and Calendar work for the
session's account through the same cursor, transaction, and retry logic as the
automatic worker. A per-account advisory lock serializes sync attempts. Gmail's
last successful batch time is stored on `google_integrations`. Calendar export
after confirmation runs after the workspace transaction commits.
[Manual mode setup](../server/README.md#manual-sync-mode)

## Verify a change

- For extraction or matching, start with the [offline harness](../server/recruiting-email-harness.md). It replays synthetic messages with deterministic model responses and prints the resulting tracker changes. It requires neither a database nor provider credentials.
- For persistence and sync, run the [PostgreSQL test suite](../server/README.md#checks). It exercises account isolation, repeated imports, reschedules, and Calendar retries with simulated providers.
- For live provider setup, follow the [Google configuration guide](../server/README.md#recruiting-inbox-and-google-calendar). To check a real installation, connect both services with the same test account, confirm one interview from Gmail, and check its time and meeting link in the primary Google Calendar.
