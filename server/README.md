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
accounts are keyed by the validated `sub` claim. Gmail and Calendar access
belong to the separate connection flow in PR 2. [Google OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect)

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
  python -m unittest discover -s tests -p 'test_workspace_api.py' -v
```

Database checks create temporary schemas and run the
[shared email cases](../tests/fixtures/email-update-cases.json) through the
[API contract](../shared/email-update-contract.md). They also exercise review
corrections, concurrent receipt confirmation, signed-in workspace isolation,
listing refresh, and demo login. Google authorization parameters are checked
with local test metadata, and the callback tests use synthetic identity claims.
