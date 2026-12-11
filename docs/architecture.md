# System architecture

## At a glance

FixNear is split into two independently run applications:

```text
Browser / installed PWA
        |
        | HTTPS JSON and multipart requests
        v
React + Vite frontend  --->  Express API  --->  MongoDB
        |                         |                 |
        |                         +--> Groq          +--> worker state
        |                         +--> ImageKit
        |                         +--> Gmail API
        +--> Vercel static hosting
```

The live frontend is [fix-near-gold.vercel.app](https://fix-near-gold.vercel.app). The backend deployment is configured independently; set the frontend API URL to its origin.

## Frontend

The React app is in `frontend/my-react-app/`. Vite builds static assets for Vercel, Redux Toolkit stores shared client state, and React Router defines the application routes. Tailwind CSS and Leaflet are used in the UI and map views. A service worker, web manifest, and offline page provide PWA support.

| URL | Page |
| --- | --- |
| `/` | Public landing page |
| `/issues` | Community issue feed and map |
| `/dashboard` | Signed-in user's dashboard |
| `/admin` | Admin workspace |
| `/shared-complaints/:token` | Consent-scoped shared complaint |
| `/login`, `/register` | Authentication |
| `/forgot-password`, `/reset-password` | Password recovery |

The Vercel rewrite sends application paths to `index.html` so the client router can resolve them. Frontend API service modules are grouped under `src/features/<feature>/services/`.

## Backend

The API is in `backend/` and runs as an ES-module application under Bun. `server.js` loads configuration and delegates startup and graceful shutdown to `src/server-lifecycle.js`. Startup connects to MongoDB and initializes the automatic escalation worker before opening the HTTP listener.

`src/app.js` configures CORS, JSON and form parsing, cookies, request logging, API routers, and centralized error handling. Routers are mounted under `/api`:

| Router | Responsibility |
| --- | --- |
| `auth` | Registration, login, logout, session lookup, refresh, password recovery |
| `issues` | Issue creation, browsing, search, status, support, sharing, and representative notifications |
| `admin` | Admin issue/user/inquiry management and representative/jurisdiction administration |
| `notifications` | User notifications and read/delete operations |
| `ai` | Issue classification and duplicate checks |
| `representatives` | Public representative lookup by geographic point and category |
| `contacts` | Public contact-form submission |

The backend is organized around:

- `src/controllers/` for request handlers.
- `src/routes/` for HTTP route registration and middleware.
- `src/middlewares/` for authentication, authorization, request parsing, and rate limiting.
- `src/models/` for Mongoose models and indexes.
- `src/services/` for AI, email, image hosting, SLA, and representative matching.
- `src/validators/` for request validation.
- `src/utils/` for shared domain helpers.
- `src/workers/` for automatic SLA escalation.
- `tests/` for backend automated tests.

## Key workflows

### Issue reporting and AI assistance

Authenticated users submit issues to the issue API. Optional image uploads are processed server-side and stored with ImageKit. AI classification and duplicate detection are separate authenticated endpoints; the AI provider is called from backend services so its key is not exposed to the browser.

### Representative matching and consent-based sharing

Representative lookup matches an issue's coordinates against active jurisdiction boundaries. Jurisdiction and representative records are curated by admins; imported geometries begin as drafts and must be reviewed and activated. Citizen-facing sharing sends only explicitly selected issue fields. A WhatsApp action creates a link and does not indicate that a message was sent or delivered.

### SLA escalation

The worker checks escalation rules and due issue records, stores attempts and worker leases in MongoDB, and sends email through Gmail. Ambiguous delivery outcomes pause retries for operator reconciliation to prevent duplicate messages. The complete procedure is in the [backend runbook](../backend/README.md#sla-escalation--manual-reconciliation).

## Persistence and integrations

MongoDB stores users, issues, notifications, inquiries, representatives, jurisdiction boundaries, sharing records, audit events, and escalation state. Geospatial matching depends on MongoDB geospatial indexes; worker correctness depends on declared indexes and leases. Ensure indexes are built as part of deployment.

External integrations are configured via backend environment variables:

- Groq/LangChain for AI-assisted operations.
- ImageKit for optional issue images.
- Gmail API for password recovery and representative/escalation email.

## Boundaries and responsibilities

- Authentication and role checks are enforced by backend middleware; frontend routes are not a security boundary.
- Frontend environment variables are public once bundled. Keep credentials and signing secrets in the backend environment only.
- Representative data and boundaries are operational data that require validation; they are not populated by the app automatically.
- Delivery acceptance by Gmail is not proof that a recipient read or responded to an email.
