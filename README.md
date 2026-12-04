# Switchboard

Shared multi-workspace team inbox built on Node.js 22+, TypeScript, Express, React, MongoDB (standalone), and Redis.

## Prerequisites
- Node.js 22+
- Docker (or `npm run mocks` with local MongoDB + Redis)

## Running from a Clean Clone
1. Start backing data stores and simulators (MongoDB `:27017`, Redis `:6379`, Pigeon `:4010`, Mock IdP `:4020`, Paybox `:4030`):
   ```bash
   npm run up
   npm run doctor
   ```
2. Install dependencies (`switchboard.json` `install` command):
   ```bash
   npm run scaffold:install
   ```
3. Start the backend server (`switchboard.json` `start` command, listens on `PORT` from environment, default `4000`):
   ```bash
   npm --prefix scaffold/server start
   ```
   *(For watch mode during development, use `npm run scaffold:server`.)*
4. Start the React UI dev server (Vite on `http://localhost:5173`, proxying `/api`, `/auth`, `/healthz`, `/ws` to `:4000`):
   ```bash
   npm run scaffold:web
   ```
   Open `http://localhost:5173` and sign in via the Mock IdP.

## Verification & Checks
Stop your dev server before running the harness checks (the check manages server processes on `:4001+` behind a load balancer on `:4000` and wipes application data):
```bash
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/server test
npm --prefix scaffold/web run typecheck
npm --prefix scaffold/web run build
npm run check          # Level 1 (~90 s)
npm run check:full     # Levels 1, 2, 3, and 5; writes CHECK_REPORT.json (~4 min)
```
*(On Windows, run checks from Git Bash or ensure `sh` is on `PATH` so `harness/check.js` can spawn `switchboard.json`'s `start` command.)*

## Repository Layout
- `scaffold/server/`: Stateless Express + TypeScript API, Pigeon webhook receiver, Redis-coordinated outbox worker, OIDC PKCE auth, and WebSocket gateway.
- `scaffold/web/`: Vite + React TypeScript inbox UI.
- `DECISIONS.md`: Architecture, P2 cuts, assumptions, chaos invariants, and known limitations.
- `CHECK_REPORT.json`: Output from the latest full check run.
- `ai-logs/`: Exported AI session transcript.
