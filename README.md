# Switchboard

Shared multi-workspace team inbox built on Node.js/TypeScript, Express, React, MongoDB, and Redis.

## Prerequisites
- Node.js 22+
- Docker (or local MongoDB + Redis with `npm run mocks`)

## Running from a Clean Clone
```bash
npm run up
npm run scaffold:install
npm run scaffold:server
npm run scaffold:web
```
Open `http://localhost:5173` and sign in via the Mock IdP.

## Running Checks & Tests
Stop your dev server before running the harness check:
```bash
npm --prefix scaffold/server test
npm run check          # Level 1 (~90s)
npm run check:full     # Levels 1, 2, 3, and 5; writes CHECK_REPORT.json
```

## Layout
- `scaffold/server/`: Stateless Express + TypeScript API, Pigeon webhook receiver, Redis-coordinated outbox worker, OIDC PKCE auth, and WebSocket gateway.
- `scaffold/web/`: Vite + React TypeScript inbox UI.
- `DECISIONS.md`: Architecture, P2 cuts, chaos invariants, and known limitations.
