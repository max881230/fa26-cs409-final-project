## Translation Notes From Python FastAPI to Express.js

Key porting details:

- Drop-in Fernet compatibility: `google_providers.js` implements the exact Fernet v0x80 spec (AES-128-CBC + HMAC-SHA256 with the cs409-google-refresh: SHA-256 derived key) using node:crypto, so existing encrypted refresh tokens in Postgres remain readable without re-authenticating.

- Advisory lock lifecycle: syncAccount opens a dedicated pg.Client (matching Python's with connect(settings) as db:) so session-level pg_try_advisory_lock is guaranteed to release when the connection closes rather than lingering on a pooled client.

- bytea token comparison: activeConnection compares Buffer values with .equals() rather than ===, preventing false mismatches on gmail_refresh/calendar_refresh columns.

- Additional dependencies: Add mailparser and htmlparser2 to package.json for MIME decoding and HTML link extraction. `npm install mailparser htmlparser2`

Added scripts for server migration. The `migrate` script and `seed-demo` script will require a running Postgres instance (perhaps from docker).

```
npm run server:install
npm run server:migrate
npm run server:seed-demo
npm run server:start
```