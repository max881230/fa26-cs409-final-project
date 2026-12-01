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
