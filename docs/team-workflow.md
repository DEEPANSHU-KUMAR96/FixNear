# Team workflow

These conventions are intended to keep frontend, backend, and operational changes reviewable and safe.

## Making a change

1. Start from the current shared branch and create a focused feature or fix branch.
2. Keep changes scoped to one behavior where practical. Update docs whenever routes, configuration, deployment steps, or user-visible behavior changes.
3. Reuse existing feature structure, API services, validators, middleware, and domain helpers.
4. Add or update focused tests for behavior changes, especially authorization, delivery outcomes, data ownership, and worker state transitions.
5. Run checks for every changed project:

   ```powershell
   # Backend
   Set-Location backend
   bun test

   # Frontend
   Set-Location ..\frontend\my-react-app
   pnpm lint
   pnpm build
   ```

6. Review the final diff for unrelated edits, generated output, credentials, personal data, and accidental `.env` files.
7. Open a pull request with a concise summary, verification results, screenshots for meaningful UI changes, and any deployment/configuration notes.

## Review checklist

- Does the change preserve existing API and UI behavior outside the requested scope?
- Are authentication, ownership, and admin checks enforced on the server?
- Are input validation and user-visible errors consistent with existing patterns?
- Are credentials and personal information kept out of logs and client bundles?
- Are ambiguous email or worker outcomes handled safely without duplicate sends?
- Are required environment, database index, or rollout changes documented?
- Do tests cover the behavior introduced or fixed?

## API and data changes

- Update `docs/api.md` when route paths, methods, access requirements, or API behavior changes.
- Keep route definitions, validators, controllers, and frontend service callers consistent.
- Treat MongoDB indexes and data migrations as deployment concerns: describe required rollout steps and verify compatibility with existing records.
- Never promote public registration to admin or weaken authorization as a shortcut.

## UI and PWA changes

- Check the relevant screen on desktop and a narrow viewport.
- For UI changes, include before/after screenshots in the pull request where possible.
- Consider navigation refresh/deep links, keyboard access, loading and error states, and offline behavior.
- Do not put backend secrets in frontend environment variables; all `VITE_*` values are public in built assets.

## Documentation ownership

- The root `README.md` is the project entry point.
- `docs/development.md` owns local setup and environment configuration.
- `docs/architecture.md` owns the high-level system map and feature responsibilities.
- `docs/api.md` owns the human-readable route inventory.
- `docs/operations.md` owns deployment and production run guidance.
- `backend/README.md` holds backend-specific Representative Connect and escalation reconciliation procedures.

Prefer editing the relevant guide over copying the same instructions into multiple files. Keep examples generic and never include working credentials or real user data.
