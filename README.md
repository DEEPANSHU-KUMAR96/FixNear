# FixNear

FixNear is a civic issue-reporting platform that helps residents report local problems, follow their progress, and connect reports with relevant representatives. The application combines a React progressive web app with an Express API and MongoDB-backed services.

**Live application:** [fix-near-gold.vercel.app](https://fix-near-gold.vercel.app)

## What the application does

- Lets residents report, browse, search, and support local issues.
- Provides account registration, login, password recovery, and personal dashboards.
- Uses AI-assisted issue classification and duplicate detection.
- Displays issue locations and connects reports to representatives using verified jurisdiction boundaries.
- Supports consent-based representative notifications and expiring complaint-sharing links.
- Provides administration tools for issues, users, inquiries, jurisdictions, representatives, and audit activity.
- Runs SLA-based escalation processing and exposes in-app notifications.
- Provides an installable PWA experience with offline fallback support.

## Repository layout

```text
backend/                 Express API, MongoDB models, integrations, worker, tests
frontend/my-react-app/   React, Vite, Redux, PWA client
backend/.env.example     Backend local configuration template
frontend/.env.example    Local frontend API URL template
docs/                    Developer, API, architecture, and operations guides
```

## Technology overview

| Area | Technologies |
| --- | --- |
| Frontend | React, Vite, Redux Toolkit, React Router, Tailwind CSS, Leaflet |
| Backend | Bun, Node-compatible JavaScript modules, Express 5 |
| Persistence | MongoDB with Mongoose |
| Integrations | Groq/LangChain, ImageKit, Gmail API |
| Hosting | Frontend currently published on Vercel |

The backend deployment target is environment-specific. Configure the frontend's API URL to point at the deployed backend.

## Getting started

### Prerequisites

- [Bun](https://bun.sh/) for the backend (the lockfile was created with Bun 1.4).
- Node.js and [pnpm](https://pnpm.io/) for the frontend.
- A MongoDB instance.
- Provider credentials for the backend integrations; see [configuration](docs/development.md#environment-configuration).

### 1. Configure and run the backend

From the repository root, copy the example file and fill in the required local secrets and provider credentials:

```powershell
Copy-Item backend/.env.example backend/.env
Set-Location backend
bun install
bun run dev
```

The sample environment uses port `3000`, matching the frontend's local API default. The server requires MongoDB to be reachable during startup.

### 2. Configure and run the frontend

Open a second terminal from the repository root:

```powershell
Copy-Item frontend/.env.example frontend/.env.local
Set-Location frontend/my-react-app
pnpm install
pnpm dev
```

Vite serves the frontend locally (typically at `http://localhost:5173`). The frontend environment file belongs in `frontend/`, as configured by `vite.config.js`.

### 3. Verify changes

Run the relevant checks from each project directory:

```powershell
# backend
Set-Location backend
bun test

# frontend
Set-Location ..\frontend\my-react-app
pnpm lint
pnpm build
```

## Documentation

- [Developer setup and environment configuration](docs/development.md)
- [System architecture and code map](docs/architecture.md)
- [API route reference](docs/api.md)
- [Deployment, operations, and data management](docs/operations.md)
- [Team workflow and contribution guidance](docs/team-workflow.md)
- [Backend runbook: Representative Connect and SLA reconciliation](backend/README.md)

## Important operational notes

- Public registration creates a regular account. Admin privileges must be granted by an authorized operator; see the [backend runbook](backend/README.md#admin-access).
- Representative matching depends on reviewed, active jurisdiction geometry and independently verified representative profiles and official contacts. These records are not pre-seeded.
- An ambiguous Gmail delivery result can pause automatic escalation to avoid duplicate messages. Follow the [manual reconciliation procedure](backend/README.md#sla-escalation--manual-reconciliation); do not blindly retry.
- Never commit `.env` files, API keys, refresh tokens, signing secrets, or production data.

## Contributing

Before opening a pull request, run the focused tests and checks relevant to your change, document behavior or configuration changes, and include a clear summary of user-visible impact. See the [team workflow](docs/team-workflow.md).
