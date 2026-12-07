# Email update contract

The Gmail integration reads the current user's tracked applications, matches a
source message, and records a suggestion for review. The API resolves its user
from the authenticated session. Requests carry no user ID. Application and
event IDs are opaque strings and are resolved within that user's workspace.
The JSON fixtures in [email-update-cases.json](../tests/fixtures/email-update-cases.json)
are synthetic and can be checked with
`node --test tests/email-update-contract.test.js` from the repository root.

## Look up applications

`GET /api/applications` returns `{"applications": [...]}`. Each entry exposes
`id`, `company`, `role`, `stage`, and `events`. Each event exposes
`id`, `title`, `kind`, `when`, and `url`. The event list includes past
events so the caller can resolve the event identified in a reschedule or
deadline extension.

Stages are `Saved`, `Applied`, `Interviewing`, `Offered`, `Rejected`,
and `Withdrawn`, as in [the workspace transitions](workspace.js).
Match against the company and role. If the role or original event is
uncertain, record a pending suggestion so the reviewer can resolve it.

## Record a suggestion

`POST /api/email-updates` takes the following JSON fields.

| Field | Meaning |
| --- | --- |
| `source` | `{mailboxId, messageId}`. The connector supplies the stable Gmail mailbox ID and the provider's message ID. Each contains 1–200 ASCII letters, digits, hyphens, or underscores. Keep the mailbox ID stable across reconnects. |
| `appId` | ID of one matched application in the current workspace, or `null` if unresolved. |
| `candidateAppIds` | Optional array of current workspace application IDs for an unresolved match. Omit when there are no candidates or the match is resolved. |
| `newApplication` | Optional `{company, role}` proposal for an explicit application receipt with no matched application or candidates. Use for a stage-only suggestion. |
| `title`, `from`, `excerpt` | Plain-text review fields. |
| `receivedAt` | Message receipt time in UTC RFC 3339 ending in `Z`. |
| `suggestedStage` | One of the existing application stages, or `null` if the message supports no stage. |
| `event` | `null` when there is no proposed event, or `{action, replacesEventId, title, kind, when, url}`. |

Use `action: "create"` and `replacesEventId: null` for a new event. For a
reschedule or extension, use `action: "replace"` and provide the existing
event ID from the matched application, or `null` when that target is
unresolved. The replacement keeps the original ID and kind. The old date,
time, title, and URL may help resolve the match, and only the ID identifies
the write.

| Event field | Meaning |
| --- | --- |
| `kind` | `Interview` or `Deadline`. An online assessment due date is a `Deadline`. |
| `when` | A date-only deadline is `{"date":"2026-11-25"}`. A timed event is `{"startsAt":"2026-11-20T15:30:00-06:00","timeZone":"America/Chicago"}`. Use an RFC 3339 timestamp with a known numeric offset or `Z`, and an IANA time zone that agrees with that offset at the given local time. Preserve date-only values as calendar dates. Use `null` for an event whose schedule needs manual review. |
| `url` | The HTTP(S) meeting link for an interview or the HTTP(S) assessment link for its deadline. Use `null` if the message supplies no link. A replacement with `null` inherits the original event URL. |

The result is `{id, status}`. A new suggestion starts as `pending`. The
first record for a given `(session user, mailboxId, messageId)` wins. A replay
returns the original ID and current status without changing the stored
proposal. A suggestion ID is `gmail:<mailboxId>:<messageId>`, scoped to the
user. Recording leaves the tracker and calendar as they were.

## Apply a decision once

`POST /api/email-updates/{id}/decision` takes
`{"status":"accepted","stage":"Interviewing"}` or `{"status":"ignored"}`.
On acceptance the reviewer's `stage` is required and may differ from
`suggestedStage`. The reviewer may send an optional `when` to edit the
proposed event schedule, using the same date-only or timed shape as
`event.when`. Omit `when` to keep the proposed schedule. If the proposal's
`when` is `null`, confirmation requires a valid schedule. Stage-only
suggestions take no `when`.

The reviewer can supply an `appId` from their workspace to resolve an
unmatched suggestion or correct the proposed match. Candidates are review hints.
To confirm a stored `newApplication` proposal, send `createApplication: true`.
For a stage-only update or a new event, the reviewer can enter their own
`manualApplication: {company, role}`. Send at most one of these application
selectors. A newly created application uses the chosen company and role,
the confirmed stage, and ID `app:<suggestion ID>`. The transaction rechecks the company
and role against tracked applications for this user, ignoring case and
surrounding spaces. If one already exists, the API returns HTTP 409 with
`detail: {message, applicationIds}` and keeps the suggestion pending. The
reviewer can then select an existing application and confirm.

For a replacement, the reviewer can supply `replacesEventId` to resolve or
correct the proposed event. The target must have the same kind and belong to
the application selected at confirmation. An ignore decision needs only its
status, even when the application, schedule, or event target is unresolved.

Accepting a pending suggestion saves the confirmed stage, a single history
entry, any application creation or event change, and the decision in one
transaction. A new event gets ID `event:<suggestion ID>`. A replacement updates
the existing event in place. Ignoring saves only the ignored decision. The first
terminal decision wins, including concurrent requests. A retry returns the
original decision result even if the requested decision differs.

The decision response is `{id, status, appId, confirmedStage, event}`. On
acceptance the response carries the resolved application ID, stage, and saved
event snapshot, with `event: null` for a stage-only update. On ignore `appId`
is the original match, which may be `null`, and the other two fields are `null`.
Successful record and decision requests return HTTP 200. A missing session
returns 401. Missing or out-of-workspace IDs return 404. Invalid payloads,
including an event of the wrong kind for its replacement target, return 422.

## Fixture format

`applications` is the initial lookup result's application array. Process
`cases` in order. For a new message, build `source` from the top-level
`mailboxId` and `message.id`, and copy `message.from` and
`message.receivedAt` alongside the expected `record` fields. `recorded` is
the record response, `decision` is the review request, and `decided` is the
expected decision response. A case with `replayOf` resends the named case's
message and record request.
