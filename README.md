# Job Application Helper

A React workspace for finding software engineering roles, tracking applications,
reviewing recruiting updates, and preparing for interviews. FastAPI and
PostgreSQL store each account's workspace.

## Run locally

Use Python 3.11+, Node.js 22.12+, and a local PostgreSQL server. Run these
commands from the repository root. The Docker command starts a local
PostgreSQL instance with the development settings in `.env.example`.

```sh
docker run -d --name cs409-postgres -p 127.0.0.1:55409:5432 \
  -e POSTGRES_USER=cs409 -e POSTGRES_PASSWORD=local-demo -e POSTGRES_DB=cs409 postgres:17-alpine
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r server/requirements.txt
python -m server.cli migrate
python -m server.cli seed-demo
npm ci
npm run build
python -m uvicorn server.main:app --no-access-log
```

Open [the local workspace](http://127.0.0.1:8000) and choose **Open demo**.
The demo uses synthetic roles and recruiting emails for a UIUC CS
undergraduate seeking new-grad software engineering roles. Reopening the
demo in the same browser restores that browser's demo workspace. A separate
browser profile gets its own workspace.

For Vite development, start the API with
`APP_ORIGIN=http://127.0.0.1:5173 python -m uvicorn server.main:app --no-access-log`
and run `npm run dev` in a second terminal. Open the Vite URL using
`127.0.0.1`. Frontend source lives in `client/src/`. The production build
generates `client/dist/`.

## Google sign-in and listing refresh

See the [backend setup](server/README.md) for the Google redirect URI,
live listing refresh, ranking, and test commands. Email update request
and response fields are documented in the [shared contract](shared/email-update-contract.md).

## Workspace behavior

- **Discover** ranks the initial feed using saved career level, location, and
  work-arrangement preferences. Search and field filters narrow the results
  for the current visit. Skip moves a role to Skipped, where it can be restored.
  The tracker keeps the application and its notes when a role is skipped.
- **Applications** stores stages and preparation notes. The Apply link opens
  the original listing or careers site. Confirming that you applied updates
  the stage from Saved to Applied.
- **Updates** records suggestions for review. Confirmation saves the stage,
  history, and event together. Ignoring saves the decision. Reschedules and
  extensions edit existing calendar events. Decisions are final and retries
  return the stored result.
- **Calendar** shows appointment times in their recorded time zones. Date-only
  deadlines show only their dates. Meeting and assessment links appear in
  the schedule and application details.
- **Appearance** offers Light, Dark, and System modes and is stored per browser.

The earlier browser-only prototype's data remains in browser storage. The
server-backed demo starts with its own seeded records.

## Project notes

See the [UI and repository design](docs/design/ui-and-repository-design.md),
[prototype evaluation tasks](docs/heuristic-evaluation/tasks.md), and
[dependency advisory record](docs/dependency-advisories.md).
