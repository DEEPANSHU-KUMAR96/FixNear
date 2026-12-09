import mongoose from "mongoose";
import Issue from "../models/issue.model.js";
import EscalationRule from "../models/escalation-rule.model.js";
import IssueEscalation from "../models/issue-escalation.model.js";
import Notification from "../models/notification.model.js";
import User from "../models/user.model.js";
import {
    buildInitialSlaSchedule,
    cancelIssueEscalation,
    reactivateIssueEscalation,
    resolveIssueEscalation,
    syncIssueEscalationOnMutation,
} from "../services/escalation-sla.service.js";
import { uploadIssueImage } from "../services/imagekit.service.js";
import { lookupRepresentativesForPoint } from "../services/representative-mapping.service.js";
import { toIssueView, toPublicIssueView } from "../utils/issue-view.utils.js";
import { parseCoordinate } from "../utils/representative-mapping.utils.js";
import { guardDatabaseReady, handleControllerError } from "../utils/db-error.utils.js";

const unavailableRepresentativeContext = (code, message) => ({
    mappingStatus: "unavailable",
    matches: [],
    warnings: [{ code, message }],
    evaluatedAt: new Date(),
});

const getRepresentativeContext = async (issue) => {
    const coordinates = issue.geoLocation?.coordinates;
    if (
        issue.geoLocation?.type !== "Point" ||
        !Array.isArray(coordinates) ||
        coordinates.length !== 2
    ) {
        return unavailableRepresentativeContext(
            "complaint_location_unavailable",
            "Add a map pin to identify local representative jurisdictions."
        );
    }

    const mapping = await lookupRepresentativesForPoint({
        longitude: coordinates[0],
        latitude: coordinates[1],
        category: issue.category,
    });
    return {
        mappingStatus: mapping.mappingStatus,
        matches: mapping.matches.map((group) => ({
            kind: group.kind,
            status: group.status,
            jurisdictionIds: group.jurisdictions.map((item) => item._id),
            representativeIds: group.representatives.map((item) => item.id),
        })),
        warnings: mapping.warnings,
        evaluatedAt: new Date(),
    };
};

const uploadImageFromRequest = async (req, res) => {
    if (!req.file) return null;

    try {
        return await uploadIssueImage(req.file);
    } catch (error) {
        console.error("Failed to upload issue image:", error);
        res.status(error.code === "IMAGEKIT_NOT_CONFIGURED" ? 503 : 502).json({
            success: false,
            message: error.code === "IMAGEKIT_NOT_CONFIGURED"
                ? "Image upload is not configured"
                : "Failed to upload issue image",
        });
        return false;
    }
};

const initializeIssueEscalation = async (issue) => {
    try {
        const rule = await EscalationRule.findOne({
            category: issue.category,
            priority: issue.priority,
            isActive: true,
        }).lean();

        if (!rule) {
            console.warn(
                `No active escalation rule found for category "${issue.category}" and priority "${issue.priority}" (issue ${issue._id}); skipping SLA escalation initialization.`
            );
            return null;
        }

        const { dueAt, nextEscalationAt } = buildInitialSlaSchedule({ issue, rule });
        const isResolved = issue.status === "Resolved";

        return await IssueEscalation.create({
            issueId: issue._id,
            ruleId: rule._id,
            dueAt,
            nextEscalationAt: isResolved ? null : nextEscalationAt,
            scheduleAnchorAt: issue.createdAt || new Date(),
            escalationEpoch: 1,
            escalationStatus: isResolved ? "resolved" : "active",
            ...(isResolved && { resolvedAt: new Date(), statusReason: "issue_resolved" }),
        });
    } catch (error) {
        if (error?.code === 11000) {
            console.warn(`Duplicate IssueEscalation prevented for issue ${issue._id}.`);
            return null;
        }
        console.error(`Failed to initialize SLA escalation for issue ${issue._id}:`, error);
        return null;
    }
};

export const createIssue = async (req, res) => {
    const { title, description, category, location, status, priority, latitude,
        longitude, } = req.body;

    if (!title || !description || !category || !location) {
        return res.status(400).json({
            success: false,
            message: "Title, description, category, and location are required",
        });
    }
    const hasLatitude = latitude !== undefined && latitude !== null && String(latitude).trim() !== "";
    const hasLongitude = longitude !== undefined && longitude !== null && String(longitude).trim() !== "";

    if (hasLatitude !== hasLongitude) {
        return res.status(400).json({
            success: false,
            message: "Both latitude and longitude are required together",
        });
    }

    let geoLocation;

    if (hasLatitude && hasLongitude) {
        const lat = parseCoordinate(String(latitude));
        const lng = parseCoordinate(String(longitude));

        if (
            !Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            lat < -90 || lat > 90 ||
            lng < -180 || lng > 180
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid geographical coordinates",
            });
        }

        geoLocation = {
            type: "Point",
            coordinates: [lng, lat],
        };
    }


    if (!guardDatabaseReady(res, "createIssue")) {
        return;
    }

    try {
        const uploadedImage = await uploadImageFromRequest(req, res);
        if (uploadedImage === false) return;

        const issue = await Issue.create({
            title: title ? title.trim() : title,
            description: description ? description.trim() : description,
            category,
            location: location ? location.trim() : location,
            image: uploadedImage?.url,
            status: status || "Reported",
            priority: priority || "Medium",
            ...(geoLocation && { geoLocation }),
            createdBy: req.user._id,
        });

        try {
            issue.representativeContext = await getRepresentativeContext(issue);
            await issue.save();
        } catch (mappingError) {
            console.error("Could not tag complaint with representative jurisdictions:", mappingError);
            issue.representativeContext = unavailableRepresentativeContext(
                "representative_mapping_unavailable",
                "Representative mapping is temporarily unavailable; no representative was assigned."
            );
        }

        await initializeIssueEscalation(issue);

        await Notification.create({
            userId: req.user._id,
            title: "Issue Reported",
            message: `Your complaint "${issue.title}" has been registered successfully.`,
            type: "issue_created",
            issueId: issue._id,
            read: false,
        }).catch(() => { });

        // Also notify all admins about the newly submitted issue
        try {
            const admins = await User.find({ role: "admin" }).select("_id").lean();
            if (admins && admins.length > 0) {
                const adminNotifications = admins
                    .filter((admin) => String(admin._id) !== String(req.user._id))
                    .map((admin) => ({
                        userId: admin._id,
                        title: "New Civic Issue Reported",
                        message: `New complaint "${issue.title}" reported at ${issue.location} (${issue.category}).`,
                        type: "issue_created",
                        issueId: issue._id,
                        read: false,
                    }));
                if (adminNotifications.length > 0) {
                    await Notification.insertMany(adminNotifications);
                }
            }
        } catch (adminNotifErr) {
            console.error("Failed to notify admins of new issue:", adminNotifErr);
        }

        return res.status(201).json({
            success: true,
            message: "Issue created successfully",
            issue,
        });
    } catch (error) {
        if (error.name === "ValidationError") {
            const messages = Object.values(error.errors).map(val => val.message);
            return res.status(400).json({
                success: false,
                message: messages.join('. '),
            });
        }
        return handleControllerError(res, error, {
            context: "createIssue",
            fallbackMessage: "Error creating issue",
        });
    }
};

export const getAllIssues = async (req, res) => {
    if (!guardDatabaseReady(res, "getAllIssues")) {
        return;
    }

    try {
        const issues = await Issue.find()
            .select("-createdBy -geoLocation -representativeContext")
            .sort({ _id: -1 });

        if (!issues) {
            return res.status(404).json({
                success: false,
                message: "No issues found",
            });
        }
        return res.status(200).json({
            success: true,
            message: "All issues fetched successfully",
            issues: issues.map((issue) => toPublicIssueView(issue, req.user?._id)),
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getAllIssues",
            fallbackMessage: "Error fetching all issues",
        });
    }
};

export const getIssue = async (req, res) => {
    if (!guardDatabaseReady(res, "getIssue")) {
        return;
    }

    try {
        const issues = await Issue.find({ createdBy: req.user._id }).sort({ _id: -1 });

        if (!issues) {
            return res.status(404).json({
                success: false,
                message: "No issues found",
            });
        }
        return res.status(200).json({
            success: true,
            message: "Issues fetched successfully",
            issues: issues.map((issue) => toIssueView(issue, req.user._id)),
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getIssue",
            fallbackMessage: "Error getting issues",
        });
    }
};

export const getSingleIssue = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid issue ID",
        });
    }
    if (!guardDatabaseReady(res, "getSingleIssue")) {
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
        if (
            req.user.role !== "admin" &&
            String(issue.createdBy) !== String(req.user._id)
        ) {
            return res.status(404).json({
                success: false,
                message: "Issue not found",
            });
        }
        return res.status(200).json({
            success: true,
            message: "Issue fetched successfully",
            issue: toIssueView(issue, req.user._id),
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "getSingleIssue",
            fallbackMessage: "Error getting issue",
        });
    }
};

export const updateIssue = async (req, res) => {
    const updates = req.body;
    const allowedFields = req.user?.role === "admin"
        ? ["title", "description", "category", "location", "status", "priority"]
        : ["title", "description", "category", "location", "priority"];

    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        return res.status(400).json({
            success: false,
            message: "At least one issue field is required",
        });
    }
    const hasLatitude = Object.hasOwn(updates, "latitude");
    const hasLongitude = Object.hasOwn(updates, "longitude");
    const hasCoordinates = hasLatitude && hasLongitude;
    if (
        hasLatitude !== hasLongitude ||
        (!allowedFields.some((field) => Object.hasOwn(updates, field)) &&
            !req.file &&
            !hasCoordinates)
    ) {
        return res.status(400).json({
            success: false,
            message: hasLatitude !== hasLongitude
                ? "Both latitude and longitude are required together"
                : "At least one issue field is required",
        });
    }

    let updatedGeoLocation;
    if (hasCoordinates) {
        const hasLatitudeValue = updates.latitude !== null &&
            updates.latitude !== undefined &&
            String(updates.latitude).trim() !== "";
        const hasLongitudeValue = updates.longitude !== null &&
            updates.longitude !== undefined &&
            String(updates.longitude).trim() !== "";
        if (hasLatitudeValue !== hasLongitudeValue) {
            return res.status(400).json({
                success: false,
                message: "Both latitude and longitude are required together",
            });
        }
        if (hasLatitudeValue) {
            const lat = parseCoordinate(String(updates.latitude));
            const lng = parseCoordinate(String(updates.longitude));
            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                lat < -90 || lat > 90 ||
                lng < -180 || lng > 180
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid geographical coordinates",
                });
            }
            updatedGeoLocation = { type: "Point", coordinates: [lng, lat] };
        } else {
            updatedGeoLocation = null;
        }
    }

    if (!guardDatabaseReady(res, "updateIssue")) {
        return;
    }

    try {
        const issue = await Issue.findOne({
            _id: req.params.id,
            createdBy: req.user._id
        });
        if (!issue) {
            return res.status(404).json({
                success: false,
                message: "Issue not found or unauthorized",
            });
        }

        const uploadedImage = await uploadImageFromRequest(req, res);
        if (uploadedImage === false) return;

        const previousSnapshot = {
            title: issue.title,
            description: issue.description,
            category: issue.category,
            location: issue.location,
            priority: issue.priority,
            status: issue.status,
            geoLocation: issue.geoLocation,
            representativeContext: issue.representativeContext,
            image: issue.image,
        };

        for (const field of allowedFields) {
            if (Object.hasOwn(updates, field)) {
                issue[field] = updates[field];
            }
        }
        const locationChanged = Object.hasOwn(updates, "location");
        const categoryChanged = issue.category !== previousSnapshot.category;
        const priorityChanged = issue.priority !== previousSnapshot.priority;
        if (hasCoordinates) {
            issue.geoLocation = updatedGeoLocation || undefined;
        } else if (locationChanged) {
            issue.geoLocation = undefined;
        }
        if (locationChanged || categoryChanged || hasCoordinates) {
            issue.representativeContext = await getRepresentativeContext(issue)
                .catch((mappingError) => {
                    console.error("Could not refresh representative jurisdiction tags:", mappingError);
                    return unavailableRepresentativeContext(
                        "representative_mapping_unavailable",
                        "Representative mapping is temporarily unavailable; no representative was assigned."
                    );
                });
        }
        if (uploadedImage) {
            issue.image = uploadedImage.url;
        }

        await issue.save();
        try {
            await syncIssueEscalationOnMutation(issue, {
                categoryChanged,
                priorityChanged,
                previousStatus: previousSnapshot.status,
            });
        } catch (escalationErr) {
            console.error(
                `[EscalationSync] Failed to synchronize escalation on issue ${issue._id} update; reverting issue changes:`,
                escalationErr
            );
            Object.assign(issue, previousSnapshot);
            await issue.save().catch((rollbackErr) => {
                console.error(
                    `[EscalationSync] Critical: failed to revert issue ${issue._id} after SLA sync error:`,
                    rollbackErr
                );
            });
            const isScheduleError = escalationErr?.message?.includes("Escalation deadline");
            if (isScheduleError) {
                return res.status(400).json({
                    success: false,
                    message: escalationErr.message,
                });
            }
            return handleControllerError(res, escalationErr, {
                context: "updateIssue SLA sync",
                fallbackMessage: "Failed to synchronize SLA escalation state for issue update",
            });
        }
        return res.status(200).json({
            success: true,
            message: "Issue updated successfully",
            issue: toIssueView(issue, req.user._id),
        });
    } catch (error) {
        if (error.name === "ValidationError" || error.name === "CastError") {
            return res.status(400).json({
                success: false,
                message: "Invalid issue update",
                error: error.message,
            });
        }

        return handleControllerError(res, error, {
            context: "updateIssue",
            fallbackMessage: "Error updating issue",
        });
    }
};

export const deleteIssue = async (req, res) => {
    if (!guardDatabaseReady(res, "deleteIssue")) {
        return;
    }

    try {
        const issue = await Issue.findOneAndDelete({
            _id: req.params.id,
            createdBy: req.user._id,
        });

        if (!issue) {
            return res.status(404).json({
                success: false,
                message: "Issue not found or unauthorized"
            });
        }
        try {
            await cancelIssueEscalation(issue._id);
        } catch (escalationErr) {
            console.error("Failed to cancel escalation on issue deletion:", escalationErr);
        }
        return res.status(200).json({
            success: true,
            message: "Issue deleted successfully"
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "deleteIssue",
            fallbackMessage: "Error deleting issue",
        });
    }
};

export const updateIssueStatus = async (req, res) => {
    if (req.user?.role !== "admin") {
        return res.status(403).json({
            success: false,
            message: "Access denied. Only admin can change issue status.",
        });
    }

    if (!guardDatabaseReady(res, "updateIssueStatus")) {
        return;
    }

    try {
        const { status } = req.body;

        const allowedStatuses = [
            "Reported",
            "In Progress",
            "Resolved",
        ];

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Invalid issue status",
            });
        }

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
                `[EscalationSync] Failed synchronizing escalation for status update (${previousStatus} -> ${status}) on issue ${issue._id}; reverting status:`,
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
                context: "updateIssueStatus SLA sync",
                fallbackMessage: "Failed to synchronize SLA escalation state; issue status change reverted",
            });
        }

        if (issue.createdBy) {
            const citizenId = issue.createdBy._id || issue.createdBy;
            let notifMessage = `Your complaint is now ${status}.`;
            if (status === "In Progress") {
                notifMessage = "Your complaint is now In Progress.";
            } else if (status === "Resolved") {
                notifMessage = "Your complaint has been successfully resolved.";
            }

            await Notification.create({
                userId: citizenId,
                title: issue.title ? `Issue Updated: ${issue.title}` : "Issue Status Updated",
                message: notifMessage,
                type: "status_change",
                issueId: issue._id,
                read: false,
            }).catch(() => { });
        }

        return res.status(200).json({
            success: true,
            message: "Issue status updated successfully",
            issue,
        });

    } catch (error) {
        return handleControllerError(res, error, {
            context: "updateIssueStatus",
            fallbackMessage: "Error updating issue status",
        });
    }
};

export const searchIssues = async (req, res) => {
    const { search } = req.query;

    if (search !== undefined && (typeof search !== "string" || search.length > 100)) {
        return res.status(400).json({
            success: false,
            message: "Search must be a string of 100 characters or fewer",
        });
    }

    if (!guardDatabaseReady(res, "searchIssues")) {
        return;
    }

    try {
        const filter = { createdBy: req.user._id };
        const normalizedSearch = search?.trim();

        if (normalizedSearch) {
            const escapedSearch = normalizedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const searchCondition = { $regex: escapedSearch, $options: "i" };

            filter.$or = [
                { title: searchCondition },
                { description: searchCondition },
                { category: searchCondition },
                { location: searchCondition },
                { status: searchCondition },
                { priority: searchCondition },
            ];
        }

        const issues = await Issue.find(filter).sort({ _id: -1 });
        return res.status(200).json({
            success: true,
            message: "Issues fetched successfully",
            issues: issues.map((issue) => toIssueView(issue, req.user._id)),
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "searchIssues",
            fallbackMessage: "Error searching issues",
        });
    }
};

export const toggleUpvoteIssue = async (req, res) => {
    if (!guardDatabaseReady(res, "toggleUpvoteIssue")) {
        return;
    }

    try {
        const issueId = req.params.id;
        const userId = req.user._id;

        const issue = await Issue.findById(issueId);
        if (!issue) {
            return res.status(404).json({
                success: false,
                message: "Issue not found",
            });
        }

        if (!Array.isArray(issue.upvotes)) {
            issue.upvotes = [];
        }

        const upvoteIndex = issue.upvotes.findIndex(
            (id) => id.toString() === userId.toString()
        );

        let isUpvoted = false;
        if (upvoteIndex > -1) {
            issue.upvotes.splice(upvoteIndex, 1);
            isUpvoted = false;
        } else {
            issue.upvotes.push(userId);
            isUpvoted = true;
        }

        issue.upvotesCount = issue.upvotes.length;
        await issue.save();

        if (isUpvoted && issue.createdBy && issue.createdBy.toString() !== userId.toString()) {
            await Notification.create({
                userId: issue.createdBy,
                title: "New community support",
                message: `Someone supported your issue "${issue.title}".`,
                type: "upvote",
                issueId: issue._id,
                read: false,
            }).catch(() => { });
        }

        const publicIssue = toPublicIssueView(issue, userId);

        return res.status(200).json({
            success: true,
            message: isUpvoted ? "Issue upvoted successfully" : "Upvote removed successfully",
            isUpvoted,
            upvotesCount: issue.upvotesCount,
            issue: publicIssue,
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "toggleUpvoteIssue",
            fallbackMessage: "Error processing upvote",
        });
    }
};
