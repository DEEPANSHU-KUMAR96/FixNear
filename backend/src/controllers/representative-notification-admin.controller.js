import mongoose from "mongoose";
import AuditLog from "../models/audit-log.model.js";
import RepresentativeNotification from "../models/representative-notification.model.js";

const deliveryStatuses = ["pending", "sent", "failed", "link_generated"];
const responseStatuses = ["none", "acknowledged", "action_reported", "resolution_verified"];
const sendError = (res, error, action) => {
    if (error?.name === "ValidationError" || error?.name === "CastError") {
        return res.status(400).json({ success: false, message: error.message });
    }
    console.error(`${action}:`, error);
    return res.status(500).json({ success: false, message: "Request could not be completed" });
};

const isValidResponseStatus = (status) => responseStatuses.includes(status);

export const getAdminRepresentativeNotifications = async (req, res) => {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 200);
    const query = {};

    if (req.query.deliveryStatus !== undefined) {
        if (!deliveryStatuses.includes(req.query.deliveryStatus)) {
            return res.status(400).json({ success: false, message: "Invalid delivery status" });
        }
        query.deliveryStatus = req.query.deliveryStatus;
    }
    if (req.query.responseStatus !== undefined) {
        if (!responseStatuses.includes(req.query.responseStatus)) {
            return res.status(400).json({ success: false, message: "Invalid response status" });
        }
        query.responseStatus = req.query.responseStatus;
    }

    try {
        const notifications = await RepresentativeNotification.find(query)
            .select("issueId representativeId channel deliveryStatus responseStatus responseUpdatedAt responseUpdatedBy createdAt errorCode")
            .populate("issueId", "title status")
            .populate("representativeId", "name officeType officialTitle")
            .populate("responseUpdatedBy", "name")
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();
        return res.status(200).json({ success: true, notifications });
    } catch (error) {
        return sendError(res, error, "Failed to fetch representative notification history");
    }
};

export const updateAdminRepresentativeResponse = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid notification ID" });
    }
    if (!isValidResponseStatus(req.body?.responseStatus)) {
        return res.status(400).json({ success: false, message: "Invalid representative response status" });
    }

    let audit;
    try {
        const existing = await RepresentativeNotification.findById(req.params.id)
            .select("issueId representativeId responseStatus")
            .lean();
        if (!existing) {
            return res.status(404).json({ success: false, message: "Notification not found" });
        }
        if (existing.responseStatus === req.body.responseStatus) {
            const notification = await RepresentativeNotification.findById(existing._id)
                .select("issueId representativeId channel deliveryStatus responseStatus responseUpdatedAt responseUpdatedBy createdAt errorCode")
                .populate("issueId", "title status")
                .populate("representativeId", "name officeType officialTitle")
                .populate("responseUpdatedBy", "name")
                .lean();
            if (!notification) {
                return res.status(404).json({ success: false, message: "Notification not found" });
            }
            return res.status(200).json({ success: true, notification });
        }

        audit = await AuditLog.create({
            actorId: req.user._id,
            action: "update_response_status",
            entityType: "RepresentativeNotification",
            entityId: existing._id,
            outcome: "started",
            details: {
                issueId: existing.issueId,
                representativeId: existing.representativeId,
                previousStatus: existing.responseStatus,
                newStatus: req.body.responseStatus,
            },
        });

        const notification = await RepresentativeNotification.findOneAndUpdate(
            { _id: existing._id, responseStatus: existing.responseStatus },
            {
                $set: {
                    responseStatus: req.body.responseStatus,
                    responseUpdatedAt: new Date(),
                    responseUpdatedBy: req.user._id,
                },
            },
            { returnDocument: "after", runValidators: true }
        )
            .populate("issueId", "title status")
            .populate("representativeId", "name officeType officialTitle")
            .populate("responseUpdatedBy", "name")
            .lean();

        if (!notification) {
            audit.outcome = "failed";
            audit.errorCode = "concurrent_update";
            await audit.save();
            return res.status(409).json({
                success: false,
                message: "The response status changed concurrently; refresh and try again",
            });
        }

        audit.outcome = "succeeded";
        await audit.save();
        return res.status(200).json({ success: true, notification });
    } catch (error) {
        if (audit) {
            audit.outcome = "failed";
            audit.errorCode = error?.code === 11000 ? "duplicate_record" : error?.name || "update_failed";
            await audit.save().catch((auditError) => {
                console.error("Failed to finalize representative response audit:", auditError);
            });
        }
        return sendError(res, error, "Failed to update representative response status");
    }
};
