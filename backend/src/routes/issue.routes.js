import { Router } from 'express';
import { 
    createIssue, 
    deleteIssue, 
    getAllIssues, 
    getIssue, 
    getSingleIssue, 
    searchIssues, 
    updateIssue, 
    updateIssueStatus,
    toggleUpvoteIssue
} from '../controllers/issue.controller.js';
import { optionalProtect, protect } from '../middlewares/auth.middleware.js';
import { adminMiddleware } from '../middlewares/admin.middleware.js';
import { parseIssueImage } from '../middlewares/issue-image.middleware.js';
import { createIssueValidator } from '../validators/issue.validator.js';
import { rateLimitByUser } from "../middlewares/rate-limit.middleware.js";
import {
    createWhatsAppShare,
    getIssueRepresentativeConnect,
    getIssueRepresentativeNotifications,
    getSharedIssue,
    revokeIssueShare,
    sendRepresentativeEmails,
} from "../controllers/representative-escalation.controller.js";

const router = Router();

router.post('/create', protect, parseIssueImage, createIssueValidator, createIssue);

router.get("/shared/:token", getSharedIssue);

router.get('/all', optionalProtect, getAllIssues);

router.get('/get-issue', protect, getIssue);

router.get('/my', protect, searchIssues);

router.get(
    "/:id/representative-connect",
    protect,
    getIssueRepresentativeConnect
);
router.get(
    "/:id/representative-notifications",
    protect,
    getIssueRepresentativeNotifications
);
router.post(
    "/:id/representative-notifications",
    protect,
    rateLimitByUser({ scope: "representative-email", limit: 5, windowMs: 60 * 60 * 1000 }),
    sendRepresentativeEmails
);
router.post(
    "/:id/whatsapp-share",
    protect,
    rateLimitByUser({ scope: "representative-whatsapp", limit: 10, windowMs: 60 * 60 * 1000 }),
    createWhatsAppShare
);
router.post("/:id/shares/:shareId/revoke", protect, revokeIssueShare);

router.get('/:id', protect, getSingleIssue);

router.patch('/:id', protect, parseIssueImage, updateIssue);

router.delete('/:id', protect, deleteIssue);

router.patch('/:id/status', protect, adminMiddleware, updateIssueStatus);

router.post('/:id/upvote', protect, toggleUpvoteIssue);
router.patch('/:id/upvote', protect, toggleUpvoteIssue);

export default router;
