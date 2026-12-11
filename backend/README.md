# FixNear Backend

The FixNear backend is an Express API running on Bun with MongoDB persistence. For repository-wide setup, environment variables, tests, and architecture, start with the [project README](../README.md) and [developer setup guide](../docs/development.md).

This runbook covers backend-specific admin access, image uploads, representative operations, and safe SLA email reconciliation.

## Admin access

Public registration always creates a regular user account. To grant admin access, first register the account, then promote that user's email in MongoDB:

```javascript
db.users.updateOne(
  { email: "admin@example.com" },
  { $set: { role: "admin" } }
)
```

Admins can review and manage contact form submissions from `/admin`. The API endpoints are protected by both authentication and the admin role.

To install dependencies and start the development server:

```bash
bun install
bun run dev
```

Run the backend test suite with `bun test`.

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

`GET /api/representatives/lookup` and `GET /api/issues/shared/:token` are public; the shared-issue endpoint additionally requires a valid, unexpired token. Other issue-specific endpoints require authentication. Issue mapping and notification history are limited to the issue owner and admins; sending email or creating a WhatsApp share link is limited to the owner so an admin cannot provide consent on the citizen's behalf.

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

## SLA Escalation & Manual Reconciliation

FixNear tracks automatic SLA escalation notification attempts in the `escalationattempts` collection (`EscalationAttempt`, unique on `{ escalationId: 1, level: 1 }`) alongside SLA state in `issueescalations` (`IssueEscalation`).

### What `delivery_unknown` means and why retries halt

Gmail `users.messages.send` does not provide a reliable idempotency key. If a send request times out, is aborted on shutdown, fails with an ambiguous `5xx`/network error, or the worker loses its lease/crashes while an attempt is in `sending`, the system cannot know whether Gmail actually delivered the email:

- `EscalationAttempt.status` transitions to `"delivery_unknown"`.
- `IssueEscalation.manualReconciliationRequired` is set to `true`.
- All automatic retries for that `IssueEscalation` halt immediately to prevent duplicate escalation emails to officials.

### Finding affected records in MongoDB

Query unresolved or stale in-flight attempts and paused escalations:

```js
// Ambiguous Gmail delivery attempts awaiting operator verification
db.escalationattempts.find({ status: "delivery_unknown" }).sort({ updatedAt: -1 });

// Stale in-flight attempts whose lease already expired (will convert to delivery_unknown on next sweep)
db.escalationattempts.find({ status: "sending", leaseExpiresAt: { $lte: new Date() } });

// IssueEscalation records paused for manual reconciliation
db.issueescalations.find({ manualReconciliationRequired: true });
```

### Confirming whether Gmail sent the email

1. Inspect the flagged `EscalationAttempt` document for `issueId`, `level`, `recipientEmail`, `sendingStartedAt`, `errorCode`, and `errorMessage`.
2. Open the sender mailbox's **Sent** folder (or Google Workspace Email Log Search) and filter by `recipientEmail`, the complaint ID/title in the subject (`SLA Escalation` / issue title), and the time window starting at `sendingStartedAt`.
3. Also fetch the linked complaint (`db.issues.findOne({ _id: attempt.issueId })`) to verify whether it has already been marked `"Resolved"`.

### Safe reconciliation procedures (do not blindly resend)

Choose the branch matching what you confirmed in Gmail and the complaint status:

1. **Email WAS delivered by Gmail (do NOT resend):**
   - If the complaint is still unresolved and you located the Gmail message ID, transition the attempt back to an uncommitted `"sent"` state so the worker safely advances `IssueEscalation` on its next cycle without calling `sendEmail`:
     ```js
     db.escalationattempts.updateOne(
       { _id: attempt._id, status: "delivery_unknown" },
       {
         $set: {
           status: "sent",
           gmailMessageId: "<gmail-message-id-or-verified>",
           sentAt: new Date("<sent-timestamp>"),
           errorCode: null,
           errorMessage: null,
           escalationCommitted: false
         }
       }
     );
     db.issueescalations.updateOne(
       { _id: attempt.escalationId },
       { $set: { manualReconciliationRequired: false, nextRetryAt: null } }
     );
     ```
2. **Email was NOT delivered by Gmail:**
   - Re-queue the exact same attempt record for one controlled retry on the next cycle instead of creating a new level or blindly emailing out-of-band:
     ```js
     const retryNow = new Date();
     db.escalationattempts.updateOne(
       { _id: attempt._id, status: "delivery_unknown" },
       {
         $set: {
           status: "failed",
           nextRetryAt: retryNow,
           errorCode: "manual_requeue",
           errorMessage: "Operator verified email was not sent in Gmail Sent folder."
         }
       }
     );
     db.issueescalations.updateOne(
       { _id: attempt.escalationId, escalationStatus: { $in: ["active", "overdue", "escalated"] } },
       { $set: { manualReconciliationRequired: false, nextRetryAt: retryNow } }
     );
     ```
3. **Complaint is already `Resolved` or cancelled:**
   - Never trigger an escalation email. Clear pending retry fields and mark `IssueEscalation` terminal if still active, then mark the attempt reconciled:
     ```js
     db.issueescalations.updateOne(
       { _id: attempt.escalationId, escalationStatus: { $in: ["active", "overdue", "escalated"] } },
       {
         $set: {
           escalationStatus: "resolved",
           nextEscalationAt: null,
           nextRetryAt: null,
           manualReconciliationRequired: false,
           resolvedAt: new Date()
         }
       }
     );
     db.escalationattempts.updateOne(
       { _id: attempt._id, status: "delivery_unknown" },
       { $set: { escalationCommitted: true, committedAt: new Date() } }
     );
     ```
