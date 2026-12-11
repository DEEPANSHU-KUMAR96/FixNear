# Deployment and operations

## Deployment overview

The frontend is currently published at [fix-near-gold.vercel.app](https://fix-near-gold.vercel.app). The backend is a separate Bun service and must be deployed with network access to MongoDB and the configured external providers.

### Frontend (Vercel)

1. Configure the Vercel project to build from `frontend/my-react-app/`.
2. Set `VITE_URL` to the deployed backend API base URL, including `/api/`.
3. Configure the intended production frontend origin as the backend's `FRONTEND_URL`.
4. Confirm SPA rewrites remain enabled in `frontend/my-react-app/vercel.json`.
5. Redeploy after changing frontend environment variables; Vite embeds them at build time.

### Backend

1. Deploy the `backend/` application with Bun and run `bun install` during deployment.
2. Set all required backend values described in [developer setup](development.md#environment-configuration).
3. Set `NODE_ENV=production` and use HTTPS for the public frontend origin.
4. Allow the frontend origin through CORS. Review `src/app.js` when adding preview or custom domains.
5. Confirm MongoDB is reachable and database indexes are built.
6. Confirm email and AI integrations with non-destructive test flows before enabling production traffic.
7. Keep the escalation worker enabled in the intended production worker deployment. If more than one backend instance runs the worker, verify MongoDB lock/index setup and monitor for worker startup failures.

## MongoDB and operational data

- Build and verify model indexes as part of deployment, especially unique indexes and geospatial indexes.
- Representative and jurisdiction records are not seeded. Import jurisdiction GeoJSON as draft data, review and activate the geometry, and verify representative profiles and official contacts before use.
- Back up production data and restrict database access to authorized operators.
- Do not use manual database edits for ordinary application operations when an admin endpoint exists. The admin promotion procedure is documented in the [backend runbook](../backend/README.md#admin-access).

## Escalation worker

The worker starts with the backend unless `ESCALATION_WORKER_ENABLED=false`. It uses MongoDB leases, attempt records, and idempotent constraints to coordinate processing. Graceful shutdown stops the worker and closes the HTTP server and database connection.

### Delivery outcomes

- A recorded `sent` state means Gmail accepted the send request; it does not prove that the recipient read or acknowledged it.
- If an email outcome is ambiguous, automatic retries halt and the escalation is flagged for manual reconciliation to avoid sending duplicates.
- Inspect the relevant attempt and the sender mailbox before making a decision. Never blindly resend or create a replacement attempt.

Follow the exact state transitions in [SLA Escalation & Manual Reconciliation](../backend/README.md#sla-escalation--manual-reconciliation).

## Security and secrets

- Store backend credentials in the hosting provider's secret configuration, not in source control.
- Never put private credentials, JWT signing secrets, Gmail refresh tokens, or database credentials in `VITE_*` variables.
- Restrict admin access and rotate credentials if they are exposed.
- Use HTTPS for production endpoints and links.
- Avoid logging tokens, personal information, or provider credentials.
- Keep shared complaint fields consent-scoped; sharing a token grants access only to the fields selected when the link was created.

## Production verification checklist

- [ ] Frontend can load and deep links resolve after refresh.
- [ ] Browser requests use the production API URL and pass CORS checks.
- [ ] Backend starts only after successful MongoDB connection.
- [ ] Required MongoDB indexes are present.
- [ ] Registration, login, issue create/read, and issue image upload work with test accounts.
- [ ] Admin APIs reject non-admin users.
- [ ] Representative records and boundaries have been reviewed and verified.
- [ ] AI, email, and escalation behavior has been tested with safe recipients and non-production data.
- [ ] Logs and alerts are available for backend, database, and worker failures.
- [ ] A backup and restore procedure is known to the on-call team.
