# Offline recruiting email harness

From the repository root, run:

```sh
python3 -B -m server.recruiting_email_harness
```

The command uses Python 3.11 or later and the system IANA time-zone database.
It prints each model extraction, pending suggestion, scripted review decision,
and cumulative application change count, followed by the final applications.
The scripted decision for the ambiguous email explicitly selects a role.
The import path itself only records a pending suggestion.

The deterministic model uses the synthetic emails in
[the shared inbox](../tests/fixtures/email-update-cases.json).
The in-memory operations implement
[the email update contract](../shared/email-update-contract.md). Event
replacement uses the original event kind and schedule to find the existing ID.
The model receives plain message fields and proposes content. The application
validates values, resolves IDs against the workspace, and applies review
decisions through the shared operations.

Run the harness tests with:

```sh
python3 -B -m unittest discover -s tests -p 'test_recruiting_email.py' -v
```

## Contract gaps for backend integration

- An invitation saying “Scheduling details will follow” extracts an interview
  with no schedule. Recording it as an event currently requires a schedule,
  so the harness records a stage-only suggestion. That suggestion rejects a
  review decision supplying a time. Allow a pending event with
  `when: null` and require a valid `when` before confirmation.
- If an invitation is recorded against `app-granite-swe` and the reviewer
  identifies `app-granite-platform` as its actual application, the decision
  rejects that application ID. Accept an optional reviewer-selected `appId`
  even when the proposal has a match, and validate any replacement target
  against the selected application.
- If two different receipt messages for the same company and role are pending
  before either is confirmed, both can propose creating an application.
  The contract allocates a distinct ID per message. At confirmation, recheck
  whether that company and role are already tracked in the same transaction.
  If they are, keep the second suggestion pending so the reviewer can choose
  the existing application.
