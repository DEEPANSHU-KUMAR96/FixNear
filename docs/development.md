# Developer setup

This guide covers local setup for the FixNear frontend and backend. Keep development credentials separate from production credentials, and use test accounts and data when possible.

## Prerequisites

- Bun 1.4 or compatible for the backend.
- Node.js and pnpm for the frontend.
- A reachable MongoDB instance.
- Credentials for the backend's enabled external integrations:
  - Groq for AI classification and duplicate checks.
  - ImageKit for issue photo uploads.
  - Google OAuth/Gmail API credentials for backend email delivery.

The frontend is a Vite application and the backend is started as a Bun process. They run independently.

## Install and start

From the repository root, create the local environment files from the committed templates:

```powershell
Copy-Item backend/.env.example backend/.env
Copy-Item frontend/.env.example frontend/.env.local
```

Fill in the backend values before starting it. Then open two terminals:

```powershell
# Terminal 1
Set-Location backend
bun install
bun run dev
```

```powershell
# Terminal 2
Set-Location frontend/my-react-app
pnpm install
pnpm dev
```

The backend sample uses port `3000`; the Vite development server typically uses port `5173`. The backend connects to MongoDB before it starts accepting HTTP requests. Startup fails when required configuration is missing or MongoDB cannot be reached.

For production-like backend startup, use `bun run start`. The development script uses Bun's watch mode.

## Environment configuration

### Backend

Copy `backend/.env.example` to `backend/.env`. All variables below are required by `src/config/config.js`, unless marked optional.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port. The template sets `3000`. |
| `MONGO_URI` | MongoDB connection string. |
| `JWT_SECRET` | Access-token signing secret. |
| `JWT_REFRESH_SECRET` | Refresh-token signing secret; use a different value from `JWT_SECRET`. |
| `GOOGLE_CLIENT_ID` | Google OAuth client used by the Gmail integration. |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret. |
| `GOOGLE_REDIRECT_URI` | OAuth redirect URI configured for the Google client. |
| `GMAIL_REFRESH_TOKEN` | Gmail API refresh token for the configured sender. |
| `GMAIL_SENDER_EMAIL` | Gmail sender identity. |
| `FRONTEND_URL` | Frontend origin used in links and CORS configuration. |
| `IMAGEKIT_PUBLIC_KEY` | ImageKit public key. |
| `IMAGEKIT_PRIVATE_KEY` | ImageKit private key; server-side only. |
| `GROQ_API_KEY` | Groq API key used for AI-assisted features. |
| `GROQ_MODEL` | Model identifier used by AI features. |
| `NODE_ENV` | Optional runtime mode; defaults to `development`. |

Database connection tuning is optional and has defaults in `src/config/database.js`: `MONGO_SERVER_SELECTION_TIMEOUT_MS`, `MONGO_CONNECT_TIMEOUT_MS`, `MONGO_SOCKET_TIMEOUT_MS`, `MONGO_HEARTBEAT_FREQUENCY_MS`, `MONGO_MAX_POOL_SIZE`, and `MONGO_MIN_POOL_SIZE`.

The escalation worker also supports optional controls: `ESCALATION_WORKER_ENABLED`, `ESCALATION_LOCK_LEASE_MS`, `ESCALATION_ATTEMPT_LEASE_MS`, `ESCALATION_SEND_TIMEOUT_MS`, and `ESCALATION_SHUTDOWN_GRACE_MS`. Set `ESCALATION_WORKER_ENABLED=false` only when intentionally operating without automatic escalation. Defaults and worker behavior are implemented in `src/workers/automatic-escalation.worker.js` and `src/server-lifecycle.js`.

### Frontend

The frontend's `vite.config.js` sets `envDir` to the `frontend/` directory. Copy `frontend/.env.example` to `frontend/.env.local`.

| Variable | Purpose |
| --- | --- |
| `VITE_URL` | Backend API base URL, including `/api/`; defaults to `http://localhost:3000/api/`. |

Variables prefixed with `VITE_` are bundled into browser code and must never contain secrets. Set the production API URL in the Vercel project environment instead of committing it.

## Checks and tests

Backend tests use Bun's test runner:

```powershell
Set-Location backend
bun test
```

The frontend scripts are defined in `frontend/my-react-app/package.json`:

```powershell
Set-Location frontend/my-react-app
pnpm lint
pnpm build
```

Run the checks for every project area changed. Backend tests use `node:test` APIs and include worker behavior, database resilience, mapping, and issue utility coverage.

## Local troubleshooting

| Symptom | Check |
| --- | --- |
| Backend exits during startup | Confirm every required variable is set and `MONGO_URI` points to a reachable MongoDB instance. |
| Browser reports a CORS error | Confirm `FRONTEND_URL` matches the local frontend origin and inspect the backend's allowed origins in `src/app.js`. |
| Frontend calls the wrong API | Confirm `frontend/.env.local` has `VITE_URL` ending in `/api/`, then restart Vite after changing environment values. |
| Photo upload fails | Verify ImageKit keys in the backend environment; never put the private key in frontend configuration. |
| AI features fail | Confirm the Groq API key and a supported model identifier are configured. |
| Email or escalation delivery fails | Check the Google/Gmail credentials and follow the delivery-status guidance in the [backend runbook](../backend/README.md#sla-escalation--manual-reconciliation). |
