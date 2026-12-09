import mongoose from "mongoose";
import Contact from "../models/contact.model.js";
import Issue from "../models/issue.model.js";
import User from "../models/user.model.js";
import Notification from "../models/notification.model.js";
import {
    cancelIssueEscalation,
    reactivateIssueEscalation,
    resolveIssueEscalation,
} from "../services/escalation-sla.service.js";
import { guardDatabaseReady, handleControllerError } from "../utils/db-error.utils.js";

const inquiryStatuses = ["Pending", "Reviewed", "Responded"];
const issueStatuses = ["Reported", "In Progress", "Resolved"];

// ── Existing inquiry handlers ──────────────────────────────────────────────────

export const getAllInquiries = async (req, res) => {
    if (!guardDatabaseReady(res, "getAllInquiries")) {
        return;
    }
    try {
        const inquiries = await Contact.find().sort({ createdAt: -1 });

        if (!inquiries) {
            return res.status(404).json({
                success: false,
                message: "No inquiries found",
            });
        }
        return res.status(200).json({
            success: true,
            inquiries,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getAllInquiries",
            fallbackMessage: "Failed to fetch inquiries",
        });
    }
};

export const updateInquiryStatus = async (req, res) => {
    const { status } = req.body;
    if (!inquiryStatuses.includes(status)) {
        return res.status(400).json({
            success: false,
            message: "Invalid inquiry status",
        });
    }

    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid inquiry ID",
        });
    }

    if (!guardDatabaseReady(res, "updateInquiryStatus")) {
        return;
    }

    try {
        const inquiry = await Contact.findByIdAndUpdate(
            req.params.id,
            { status },
            { returnDocument: "after", runValidators: true }
        );
        if (!inquiry) {
            return res.status(404).json({
                success: false,
                message: "Inquiry not found",
            });
        }
        return res.status(200).json({
            success: true,
            message: "Inquiry status updated successfully",
            inquiry,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "updateInquiryStatus",
            fallbackMessage: "Failed to update inquiry status",
        });
    }
};

export const deleteInquiry = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid inquiry ID",
        });
    }

    if (!guardDatabaseReady(res, "deleteInquiry")) {
        return;
    }

    try {
        const inquiry = await Contact.findByIdAndDelete(req.params.id);
        if (!inquiry) {
            return res.status(404).json({
                success: false,
                message: "Inquiry not found",
            });
        }
        return res.status(200).json({
            success: true,
            message: "Inquiry deleted successfully",
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "deleteInquiry",
            fallbackMessage: "Failed to delete inquiry",
        });
    }
};

// ── New admin endpoints ────────────────────────────────────────────────────────

export const getAdminStats = async (req, res) => {
    if (!guardDatabaseReady(res, "getAdminStats")) {
        return;
    }
    try {
        const [totalUsers, totalIssues, pendingInquiries, resolvedIssues, inProgressIssues, reportedIssues] =
            await Promise.all([
                User.countDocuments(),
                Issue.countDocuments(),
                Contact.countDocuments({ status: "Pending" }),
                Issue.countDocuments({ status: "Resolved" }),
                Issue.countDocuments({ status: "In Progress" }),
                Issue.countDocuments({ status: "Reported" }),
            ]);

        return res.status(200).json({
            success: true,
            stats: {
                totalUsers,
                totalIssues,
                pendingInquiries,
                resolvedIssues,
                inProgressIssues,
                reportedIssues,
            },
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getAdminStats",
            fallbackMessage: "Failed to fetch admin stats",
        });
    }
};

export const getAllUsers = async (req, res) => {
    if (!guardDatabaseReady(res, "getAllUsers")) {
        return;
    }
    try {
        const users = await User.find()
            .select("name email role createdAt avatar")
            .sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            users,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getAllUsers",
            fallbackMessage: "Failed to fetch users",
        });
    }
};

export const getAdminAllIssues = async (req, res) => {
    if (!guardDatabaseReady(res, "getAdminAllIssues")) {
        return;
    }
    try {
        const issues = await Issue.find()
            .populate("createdBy", "name email")
            .sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            issues,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getAdminAllIssues",
            fallbackMessage: "Failed to fetch issues",
        });
    }
};

export const updateAdminIssueStatus = async (req, res) => {
    const { status } = req.body;

    if (!issueStatuses.includes(status)) {
        return res.status(400).json({
            success: false,
            message: "Invalid issue status",
        });
    }

    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid issue ID",
        });
    }

    if (!guardDatabaseReady(res, "updateAdminIssueStatus")) {
        return;
    }

    try {
        const issue = await Issue.findById(req.params.id);

        if (!issue) {
            return res.status(404).json({
                success: false,
                message: "Issue not found",
            });
        }

        const previousStatus = issue.status;
        if (!Array.isArray(issue.history)) {
            issue.history = [];
        }
        const previousHistoryLength = issue.history.length;

        issue.status = status;
        issue.history.push({
            status,
            changedAt: new Date(),
        });
        await issue.save();

        try {
            if (status === "Resolved") {
                await resolveIssueEscalation(issue._id);
            } else if (previousStatus === "Resolved") {
                await reactivateIssueEscalation(issue, { previousStatus });
            }
        } catch (escalationErr) {
            console.error(
                `[EscalationSync] Failed synchronizing escalation for admin status update (${previousStatus} -> ${status}) on issue ${issue._id}; reverting status:`,
                escalationErr
            );
            issue.status = previousStatus;
            issue.history = issue.history.slice(0, previousHistoryLength);
            await issue.save().catch((rollbackErr) => {
                console.error(
                    `[EscalationSync] Critical: failed reverting issue ${issue._id} status after SLA sync failure:`,
                    rollbackErr
                );
            });
            return handleControllerError(res, escalationErr, {
                context: "updateAdminIssueStatus SLA sync",
                fallbackMessage: "Failed to synchronize SLA escalation state; issue status change reverted",
            });
        }

        await issue.populate("createdBy", "name email");

        // Notify the reporting citizen of status update
        if (issue.createdBy) {
            const citizenId = issue.createdBy._id || issue.createdBy;
            let notifMessage = `Your complaint is now ${status}.`;
            if (status === "In Progress") {
                notifMessage = "Your complaint is now In Progress.";
            } else if (status === "Resolved") {
                notifMessage = "Your complaint has been successfully resolved.";
            }

            try {
                await Notification.create({
                    userId: citizenId,
                    title: issue.title ? `Issue Updated: ${issue.title}` : "Issue Status Updated",
                    message: notifMessage,
                    type: "status_change",
                    issueId: issue._id,
                    read: false,
                });
            } catch (notifErr) {
                console.error("Failed to notify user of status update:", notifErr);
            }
        }

        return res.status(200).json({
            success: true,
            message: "Issue status updated successfully",
            issue,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "updateAdminIssueStatus",
            fallbackMessage: "Failed to update issue status",
        });
    }
};

export const deleteAdminIssue = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid issue ID",
        });
    }

    if (!guardDatabaseReady(res, "deleteAdminIssue")) {
        return;
    }

    try {
        const issue = await Issue.findByIdAndDelete(req.params.id);
        if (!issue) {
            return res.status(404).json({
                success: false,
                message: "Issue not found",
            });
        }
        try {
            await cancelIssueEscalation(issue._id);
        } catch (escalationErr) {
            console.error("Failed to cancel escalation for deleted issue:", escalationErr);
        }
        return res.status(200).json({
            success: true,
            message: "Issue deleted successfully",
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "deleteAdminIssue",
            fallbackMessage: "Failed to delete issue",
        });
    }
};
