# API reference

The API base path is `/api`. The frontend selects the backend base URL through `VITE_URL`; the local default is `http://localhost:3000/api/`.

Most protected endpoints use a bearer access token. Admin endpoints require both authentication and the admin role. Public endpoints are explicitly identified below. For exact validation rules and response fields, refer to the route, validator, and controller for the feature.

## Authentication — `/api/auth`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `POST` | `/register` | Public | Create a regular user account |
| `POST` | `/login` | Public | Authenticate a user |
| `POST` | `/logout` | Public/session-aware | Log out |
| `GET` | `/me` | Authenticated | Get the current user |
| `GET` | `/refresh-token` | Refresh token | Refresh an access session |
| `POST` | `/forgot-password` | Public | Request a password reset |
| `POST` | `/reset-password` | Public | Complete a password reset |

## Issues — `/api/issues`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `POST` | `/create` | Authenticated | Create an issue; optional image upload uses multipart field `image` |
| `GET` | `/all` | Public; optional user context | Browse issues |
| `GET` | `/get-issue` | Authenticated | Get the current user's issues |
| `GET` | `/my` | Authenticated | Search/list the current user's issues; supports `search` |
| `GET` | `/:id` | Authenticated | Get an issue |
| `PATCH` | `/:id` | Authenticated owner | Update an issue; optional image upload uses multipart field `image` |
| `DELETE` | `/:id` | Authenticated owner | Delete an issue |
| `PATCH` | `/:id/status` | Admin | Update issue status |
| `POST` or `PATCH` | `/:id/upvote` | Authenticated | Toggle issue support |
| `GET` | `/shared/:token` | Public token holder | Read the consent-scoped shared issue |
| `GET` | `/:id/representative-connect` | Authenticated owner/admin | Read representative context and candidates |
| `GET` | `/:id/representative-notifications` | Authenticated owner/admin | Read notification history |
| `POST` | `/:id/representative-notifications` | Authenticated owner | Send consented issue details to selected verified contacts |
| `POST` | `/:id/whatsapp-share` | Authenticated owner | Create an expiring share link and prefilled WhatsApp URL |
| `POST` | `/:id/shares/:shareId/revoke` | Authenticated owner | Revoke a share |

Representative email and WhatsApp link requests are rate limited. Email delivery and recipient response are tracked separately. A generated WhatsApp URL does not mean the user sent a message.

## Representatives — `/api/representatives`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `GET` | `/lookup?lat=<latitude>&lng=<longitude>&category=<category>` | Public | Match a point and issue category to active representative jurisdictions |

Lookup requires valid coordinates and a supported category. It uses active polygon boundaries, not postal-code inference.

## AI — `/api/ai`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `POST` | `/classify-issue` | Authenticated | Request AI-assisted issue classification |
| `POST` | `/check-duplicates` | Authenticated | Check for potentially duplicate issues |

## Notifications — `/api/notifications`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `GET` | `/` | Authenticated | List the current user's notifications |
| `PATCH` | `/read-all` | Authenticated | Mark all notifications as read |
| `PATCH` | `/:id/read` | Authenticated | Mark one notification as read |
| `DELETE` | `/:id` | Authenticated | Delete one notification |

## Contacts — `/api/contacts`

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `POST` | `/create` | Public | Submit a contact inquiry |

## Administration — `/api/admin`

Every route in this group requires authentication and the admin role.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/stats` | Admin dashboard totals |
| `GET` | `/users` | List users |
| `GET`, `PATCH`, `DELETE` | `/issues`, `/issues/:id/status`, `/issues/:id` | Manage issues |
| `GET`, `PATCH`, `DELETE` | `/inquiries`, `/inquiries/:id/status`, `/inquiries/:id` | Manage contact inquiries |
| `GET` | `/representatives` | List representative profiles |
| `POST` | `/representatives` | Create a representative profile |
| `PATCH` | `/representatives/:id` | Update a representative profile |
| `POST` | `/representatives/:id/verify` | Verify a representative profile |
| `PATCH` | `/representatives/:id/status` | Suspend or restore a representative |
| `POST` | `/representatives/:id/contacts` | Add an official contact |
| `DELETE` | `/representatives/:id/contacts/:contactId` | Remove an official contact |
| `POST` | `/representatives/:id/contacts/:contactId/verify` | Verify an official contact |
| `GET`, `POST` | `/jurisdictions` | List or create jurisdiction records |
| `POST` | `/jurisdictions/import` | Import jurisdiction GeoJSON |
| `PATCH` | `/jurisdictions/:id` | Update a jurisdiction |
| `PATCH` | `/jurisdictions/:id/status` | Activate or suspend a jurisdiction |
| `GET` | `/representative-audit-logs` | Review representative and jurisdiction audit events |
| `GET`, `PATCH` | `/representative-notifications`, `/representative-notifications/:id/response` | Review and record representative response status |

For detailed consent rules, rate limits, delivery states, and required admin review steps, see the [backend runbook](../backend/README.md).

## Implementation references

- Route registration: `backend/src/routes/`
- Request validation: `backend/src/validators/`
- Authentication and role middleware: `backend/src/middlewares/`
- Endpoint behavior: `backend/src/controllers/`

Treat these implementation files as authoritative if this overview becomes outdated.
