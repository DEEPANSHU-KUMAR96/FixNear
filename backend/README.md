# backend

## Admin access

Public registration always creates a regular user account. To grant admin access, first register the account, then promote that user's email in MongoDB:

```javascript
db.users.updateOne(
  { email: "admin@example.com" },
  { $set: { role: "admin" } }
)
```

Admins can review and manage contact form submissions from `/admin`. The API endpoints are protected by both authentication and the admin role.

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run server.js
```

This project was created using `bun init` in bun v1.4.2. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Issue photo uploads

Set `IMAGEKIT_PUBLIC_KEY` and `IMAGEKIT_PRIVATE_KEY` in the backend `.env` file using the credentials from your ImageKit account. Keep the private key on the server and never add it to the frontend. The backend uses the private key for authenticated uploads; issue photos are optional, limited to 5 MB, and stored as an ImageKit URL on the issue.

Send issue creation or update requests as `multipart/form-data` with the image in the `image` field. Requests without an image can continue using JSON.

## Search your issues

Use the authenticated `GET /api/issues/my` endpoint to list your issues. Add the optional `search` query parameter to search issue titles, descriptions, categories, locations, statuses, and priorities. For example:

```http
GET /api/issues/my?search=water
Authorization: Bearer <token>
```

## Representative Connect

Representative Connect uses admin-curated records and verified official contacts. No representative, contact, or Faridabad boundary data is seeded. A jurisdiction GeoJSON import creates draft records; admins must review and activate the geometry and separately verify each representative profile and official contact before they can be used for matching or escalation.

Jurisdictions support wards, assembly and parliamentary constituencies, municipal areas, and department areas. Imports accept GeoJSON `Feature` or `FeatureCollection` data with `code`, `name`, and `kind` properties and a recorded HTTPS source. Point matching uses active Polygon/MultiPolygon boundaries and latitude/longitude; PIN codes are not used to assign a ward. Missing or overlapping boundaries produce warnings instead of guessed assignments. The schema declares 2dsphere and uniqueness indexes; ensure declared MongoDB indexes are built as part of deployment.

### Citizen endpoints

These endpoints require authentication unless stated otherwise. Issue mapping and escalation history are limited to the issue owner and admins; sending email or creating a WhatsApp share link is limited to the owner so an admin cannot provide consent on the citizen's behalf.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/representatives/lookup?lat=<latitude>&lng=<longitude>&category=<category>` | Look up representatives and matching jurisdictions for a point |
| `GET /api/issues/:id/representative-connect` | Get stored mapping context and current verified candidates |
| `GET /api/issues/:id/representative-notifications` | Get the owner's notification and response-status history |
| `POST /api/issues/:id/representative-notifications` | Send consented complaint details to selected verified official email addresses through the existing Gmail API service |
| `POST /api/issues/:id/whatsapp-share` | Create a consent-scoped, expiring share page and prefilled `wa.me` link; this does not send or confirm delivery |
| `POST /api/issues/:id/shares/:shareId/revoke` | Revoke an active share link |
| `GET /api/issues/shared/:token` | Read a token-protected share containing only the fields explicitly selected by the citizen |

The email request body includes `representativeIds`; the WhatsApp request body includes `representativeId`. Both include a `consent` object with `confirmed: true` and a non-empty `fields` array. Allowed fields are `title`, `description`, `category`, `location`, `status`, and `image`; unselected citizen data is not included in the message or share snapshot. Email and WhatsApp link-generation requests are limited to 5 and 10 per user per hour, respectively. A complaint/representative/channel can be notified only once.

Email delivery status (`pending`, `sent`, or `failed`) is separate from representative response status (`none`, `acknowledged`, `action_reported`, or `resolution_verified`). `sent` means Gmail accepted the request, not that it was read or acknowledged. If Gmail's response leaves delivery uncertain, the record remains `pending`; check escalation history before any retry. WhatsApp records use `link_generated`; FixNear does not claim that a message was sent or delivered.

### Admin endpoints

All `/api/admin/representatives*`, `/api/admin/jurisdictions*`, `/api/admin/representative-audit-logs`, and `/api/admin/representative-notifications*` routes require both authentication and the admin role.

- `/api/admin/representatives` manages representative profiles, official contacts, profile/contact verification, and suspension.
- `/api/admin/jurisdictions` creates and updates jurisdictions, imports GeoJSON, and activates or suspends boundary records.
- `GET /api/admin/representative-notifications` lists up to 200 recent notification records and supports `deliveryStatus`, `responseStatus`, and `limit` filters.
- `PATCH /api/admin/representative-notifications/:id/response` records an administrative response status; every change is written to the audit log.
- `GET /api/admin/representative-audit-logs` lists recent representative, jurisdiction, and response-management audit events.

Community support reuses the existing issue upvote records and endpoints; no separate support collection is used. Public issue feeds expose the aggregate count and the authenticated viewer's own support state, never the voter ID list.
