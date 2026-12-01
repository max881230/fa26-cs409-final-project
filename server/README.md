# Backend (planned)

The current project is a browser-local React prototype. Sign-in is simulated on
the client with demo / demo. No server authentication, Gmail processing, API, or
database is implemented here yet.

The planned backend uses FastAPI and PostgreSQL. The
[email update contract](../shared/email-update-contract.md) includes synthetic
fixtures that can be used before the server is available.

The frontend currently uses `client/src/mocks/fixtures.js` and the pure state
transitions in `shared/workspace.js`. Replace this local data boundary with API
requests when the backend is implemented.
