import { Router } from "express";
import { adminMiddleware } from "../middlewares/admin.middleware.js";
import { protect } from "../middlewares/auth.middleware.js";
import {
    deleteInquiry,
    getAllInquiries,
    updateInquiryStatus,
    getAdminStats,
    getAllUsers,
    getAdminAllIssues,
    updateAdminIssueStatus,
    deleteAdminIssue,
} from "../controllers/admin.controller.js";
import {
    addRepresentativeContact,
    createJurisdiction,
    createRepresentative,
    getAdminJurisdictions,
    getAdminRepresentatives,
    getRepresentativeAuditLogs,
    importJurisdictions,
    removeRepresentativeContact,
    setJurisdictionStatus,
    setRepresentativeSuspended,
    updateJurisdiction,
    updateRepresentative,
    verifyRepresentative,
    verifyRepresentativeContact,
} from "../controllers/representative-admin.controller.js";
import {
    getAdminRepresentativeNotifications,
    updateAdminRepresentativeResponse,
} from "../controllers/representative-notification-admin.controller.js";

const router = Router();

router.use(protect, adminMiddleware);

// Inquiries
router.get("/inquiries", getAllInquiries);
router.patch("/inquiries/:id/status", updateInquiryStatus);
router.delete("/inquiries/:id", deleteInquiry);

// Stats
router.get("/stats", getAdminStats);

// Users
router.get("/users", getAllUsers);

// Issues (admin-level, no ownership check)
router.get("/issues", getAdminAllIssues);
router.patch("/issues/:id/status", updateAdminIssueStatus);
router.delete("/issues/:id", deleteAdminIssue);

// Representative Connect management
router.get("/representatives", getAdminRepresentatives);
router.post("/representatives", createRepresentative);
router.patch("/representatives/:id", updateRepresentative);
router.post("/representatives/:id/verify", verifyRepresentative);
router.patch("/representatives/:id/status", setRepresentativeSuspended);
router.post("/representatives/:id/contacts", addRepresentativeContact);
router.delete(
    "/representatives/:id/contacts/:contactId",
    removeRepresentativeContact
);
router.post(
    "/representatives/:id/contacts/:contactId/verify",
    verifyRepresentativeContact
);

router.get("/jurisdictions", getAdminJurisdictions);
router.post("/jurisdictions", createJurisdiction);
router.post("/jurisdictions/import", importJurisdictions);
router.patch("/jurisdictions/:id", updateJurisdiction);
router.patch("/jurisdictions/:id/status", setJurisdictionStatus);

router.get("/representative-audit-logs", getRepresentativeAuditLogs);
router.get("/representative-notifications", getAdminRepresentativeNotifications);
router.patch(
    "/representative-notifications/:id/response",
    updateAdminRepresentativeResponse
);

export default router;
