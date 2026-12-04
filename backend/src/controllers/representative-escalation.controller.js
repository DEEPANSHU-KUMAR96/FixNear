import { createHash, randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { config } from "../config/config.js";
import Issue from "../models/issue.model.js";
import IssueShare from "../models/issue-share.model.js";
import Representative from "../models/representative.model.js";
import RepresentativeNotification from "../models/representative-notification.model.js";
import { sendEmail } from "../services/email.service.js";
import { lookupRepresentativesForPoint } from "../services/representative-mapping.service.js";
import {
    createSharedSnapshot,
    normalizeWhatsAppNumber,
    validateConsent,
} from "../utils/issue-share.utils.js";

const SHARE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const getOwnedIssue = async (req, res, { allowAdmin = true } = {}) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        res.status(400).json({ success: false, message: "Invalid complaint ID" });
        return null;
    }
    const issue = await Issue.findById(req.params.id);
    if (!issue) {
        res.status(404).json({ success: false, message: "Complaint not found" });
        return null;
    }
    if (
        (!allowAdmin || req.user.role !== "admin") &&
        String(issue.createdBy) !== String(req.user._id)
    ) {
        res.status(404).json({ success: false, message: "Complaint not found" });
        return null;
    }
    return issue;
};

const getIssueMapping = async (issue) => {
    const coordinates = issue.geoLocation?.coordinates;
    if (
        issue.geoLocation?.type !== "Point" ||
        !Array.isArray(coordinates) ||
        coordinates.length !== 2
    ) {
        return {
            mappingStatus: "unavailable",
            matches: [],
            warnings: [{
                code: "complaint_location_unavailable",
                message: "This complaint has no map pin, so representative jurisdictions cannot be identified.",
            }],
        };
    }
    return lookupRepresentativesForPoint({
        longitude: coordinates[0],
        latitude: coordinates[1],
        category: issue.category,
    });
};

const toPublicRepresentativeIds = (mapping) =>
    new Set(mapping.matches.flatMap((group) =>
        group.representatives.map((representative) => String(representative.id))
    ));

const buildShareUrl = (token) => {
    let frontendUrl;
    try {
        frontendUrl = new URL(config.FRONTEND_URL);
    } catch {
        const error = new Error("Complaint sharing is not configured");
        error.statusCode = 503;
        throw error;
    }
    if (config.NODE_ENV === "production" && frontendUrl.protocol !== "https:") {
        const error = new Error("Secure complaint sharing is not configured");
        error.statusCode = 503;
        throw error;
    }
    return new URL(`/shared-complaints/${token}`, frontendUrl).toString();
};

export const getIssueRepresentativeConnect = async (req, res) => {
    try {
        const issue = await getOwnedIssue(req, res);
        if (!issue) return;
        const mapping = await getIssueMapping(issue);
        return res.status(200).json({ success: true, ...mapping });
    } catch (error) {
        console.error("Failed to map complaint representatives:", error);
        return res.status(500).json({
            success: false,
            message: "Representative mapping is temporarily unavailable",
        });
    }
};

export const getIssueRepresentativeNotifications = async (req, res) => {
    try {
        const issue = await getOwnedIssue(req, res);
        if (!issue) return;
        const notifications = await RepresentativeNotification.find({ issueId: issue._id })
            .select("issueId representativeId channel deliveryStatus responseStatus createdAt linkGeneratedAt shareId")
            .populate("representativeId", "name officeType officialTitle")
            .populate("shareId", "revokedAt expiresAt")
            .sort({ createdAt: -1 })
            .lean();
        const now = new Date();
        const history = notifications.map((notification) => ({
            ...notification,
            canRevokeShare: Boolean(
                notification.shareId &&
                !notification.shareId.revokedAt &&
                notification.shareId.expiresAt > now
            ),
        }));
        return res.status(200).json({ success: true, notifications: history });
    } catch (error) {
        console.error("Failed to fetch complaint escalation history:", error);
        return res.status(500).json({
            success: false,
            message: "Escalation history is temporarily unavailable",
        });
    }
};

export const sendRepresentativeEmails = async (req, res) => {
    try {
        const issue = await getOwnedIssue(req, res, { allowAdmin: false });
        if (!issue) return;
        const fields = validateConsent(req.body?.consent);
        const representativeIds = req.body?.representativeIds;
        if (
            !fields ||
            !Array.isArray(representativeIds) ||
            representativeIds.length < 1 ||
            representativeIds.length > 10 ||
            representativeIds.some((id) => !mongoose.isObjectIdOrHexString(id)) ||
            new Set(representativeIds.map(String)).size !== representativeIds.length
        ) {
            return res.status(400).json({
                success: false,
                message: "Explicit consent and 1–10 unique representative IDs are required",
            });
        }

        const mapping = await getIssueMapping(issue);
        const mappedIds = toPublicRepresentativeIds(mapping);
        if (representativeIds.some((id) => !mappedIds.has(String(id)))) {
            return res.status(400).json({
                success: false,
                message: "Select only verified representatives matched to this complaint location",
            });
        }

        const representatives = await Representative.find({
            _id: { $in: representativeIds },
            status: "active",
            verificationStatus: "verified",
        }).lean();
        if (representatives.length !== representativeIds.length) {
            return res.status(400).json({
                success: false,
                message: "One or more selected representatives are no longer active and verified",
            });
        }
        const deliveryTargets = representatives.map((representative) => ({
            representative,
            contact: representative.officialContacts.find(
                (item) => item.type === "email" && item.isVerified
            ),
        }));
        if (deliveryTargets.some((target) => !target.contact)) {
            return res.status(400).json({
                success: false,
                message: "Every selected representative must have a verified official email address",
            });
        }

        const sharedSnapshot = createSharedSnapshot(issue, fields);
        const reservations = [];
        try {
            for (const { representative, contact } of deliveryTargets) {
                reservations.push(await RepresentativeNotification.create({
                    issueId: issue._id,
                    representativeId: representative._id,
                    createdBy: req.user._id,
                    channel: "email",
                    deliveryStatus: "pending",
                    recipientAddress: contact.value,
                    consentedFields: fields,
                    sharedSnapshot,
                }));
            }
        } catch (error) {
            if (reservations.length) {
                await RepresentativeNotification.updateMany(
                    { _id: { $in: reservations.map((item) => item._id) }, deliveryStatus: "pending" },
                    { $set: { deliveryStatus: "failed", errorCode: "reservation_aborted" } }
                );
            }
            if (error.code === 11000) {
                return res.status(409).json({
                    success: false,
                    message: "A notification for this complaint and representative was already attempted",
                });
            }
            throw error;
        }

        const results = [];
        const persistenceFailures = [];
        for (let index = 0; index < reservations.length; index += 1) {
            const reservation = reservations[index];
            const { representative, contact } = deliveryTargets[index];
            const messageLines = Object.entries(sharedSnapshot)
                .map(([field, value]) => `${field}: ${value}`);
            let sent;
            try {
                sent = await sendEmail({
                    to: contact.value,
                    subject: "A citizen shared a civic complaint through FixNear",
                    text: [
                        `A citizen has chosen to share a FixNear civic complaint with ${representative.name}.`,
                        "",
                        ...messageLines,
                        "",
                        "This email was sent through FixNear using the citizen's explicit sharing consent.",
                    ].join("\n"),
                });
            } catch (error) {
                console.error("Representative email delivery failed:", {
                    notificationId: String(reservation._id),
                    error: error.message,
                });
                const outcomeUnknown = error.deliveryOutcomeUnknown === true;
                const deliveryStatus = outcomeUnknown ? "pending" : "failed";
                try {
                    const saved = await RepresentativeNotification.findByIdAndUpdate(
                        reservation._id,
                        {
                            $set: {
                                deliveryStatus,
                                errorCode: outcomeUnknown ? "gmail_outcome_unknown" : "gmail_send_failed",
                            },
                        },
                        { returnDocument: "after" }
                    );
                    if (!saved) throw new Error("Email outcome status could not be recorded");
                    results.push({
                        notificationId: reservation._id,
                        representativeId: representative._id,
                        representativeName: representative.name,
                        deliveryStatus: saved.deliveryStatus,
                    });
                } catch (saveError) {
                    console.error("Failed to record representative email failure:", {
                        notificationId: String(reservation._id),
                        error: saveError.message,
                    });
                    persistenceFailures.push(reservation._id);
                    results.push({
                        notificationId: reservation._id,
                        representativeId: representative._id,
                        representativeName: representative.name,
                        deliveryStatus: "pending",
                    });
                }
                continue;
            }

            try {
                const saved = await RepresentativeNotification.findByIdAndUpdate(
                    reservation._id,
                    {
                        $set: {
                            deliveryStatus: "sent",
                            gmailMessageId: sent.id,
                            errorCode: "",
                        },
                    },
                    { returnDocument: "after" }
                );
                if (!saved) throw new Error("Accepted email status could not be recorded");
                results.push({
                    notificationId: reservation._id,
                    representativeId: representative._id,
                    representativeName: representative.name,
                    deliveryStatus: saved.deliveryStatus,
                });
            } catch (error) {
                console.error("Failed to record accepted representative email:", {
                    notificationId: String(reservation._id),
                    error: error.message,
                });
                persistenceFailures.push(reservation._id);
                results.push({
                    notificationId: reservation._id,
                    representativeId: representative._id,
                    representativeName: representative.name,
                    deliveryStatus: "pending",
                });
            }
        }

        if (persistenceFailures.length > 0) {
            return res.status(503).json({
                success: false,
                message: "Some delivery outcomes could not be recorded. Check escalation history before retrying.",
                results,
            });
        }

        return res.status(200).json({
            success: true,
            message: results.some((result) => result.deliveryStatus === "pending")
                ? "Some email outcomes are pending confirmation. Check escalation history before retrying."
                : "Email delivery attempts recorded; representative responses are tracked separately.",
            results,
        });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ success: false, message: error.message });
        }
        console.error("Failed to send representative notifications:", error);
        return res.status(500).json({
            success: false,
            message: "Representative notification could not be completed",
        });
    }
};

export const createWhatsAppShare = async (req, res) => {
    try {
        const issue = await getOwnedIssue(req, res, { allowAdmin: false });
        if (!issue) return;
        const fields = validateConsent(req.body?.consent);
        const representativeId = req.body?.representativeId;
        if (!fields || !mongoose.isObjectIdOrHexString(representativeId)) {
            return res.status(400).json({
                success: false,
                message: "Explicit consent and a valid representative ID are required",
            });
        }

        const mapping = await getIssueMapping(issue);
        if (!toPublicRepresentativeIds(mapping).has(String(representativeId))) {
            return res.status(400).json({
                success: false,
                message: "Select a verified representative matched to this complaint location",
            });
        }
        const representative = await Representative.findOne({
            _id: representativeId,
            status: "active",
            verificationStatus: "verified",
        }).lean();
        const phone = representative?.officialContacts.find(
            (item) => item.type === "phone" && item.isVerified
        );
        const whatsappNumber = phone ? normalizeWhatsAppNumber(phone.value) : null;
        if (!representative || !whatsappNumber) {
            return res.status(400).json({
                success: false,
                message: "The representative must have a verified international WhatsApp number",
            });
        }

        const token = randomBytes(32).toString("hex");
        const shareUrl = buildShareUrl(token);
        const sharedSnapshot = createSharedSnapshot(issue, fields);
        const expiresAt = new Date(Date.now() + SHARE_TTL_MS);
        const share = await IssueShare.create({
            tokenHash: createHash("sha256").update(token).digest("hex"),
            issueId: issue._id,
            representativeId: representative._id,
            createdBy: req.user._id,
            consentedFields: fields,
            sharedSnapshot,
            expiresAt,
        });

        let notification;
        try {
            notification = await RepresentativeNotification.create({
                issueId: issue._id,
                representativeId: representative._id,
                createdBy: req.user._id,
                channel: "whatsapp",
                deliveryStatus: "link_generated",
                recipientAddress: phone.value,
                consentedFields: fields,
                sharedSnapshot,
                linkGeneratedAt: new Date(),
                shareId: share._id,
            });
        } catch (error) {
            await IssueShare.deleteOne({ _id: share._id, createdBy: req.user._id });
            if (error.code === 11000) {
                return res.status(409).json({
                    success: false,
                    message: "A WhatsApp share link for this complaint and representative was already generated",
                });
            }
            throw error;
        }

        const whatsappUrl = new URL(`https://wa.me/${whatsappNumber}`);
        whatsappUrl.searchParams.set(
            "text",
            `A citizen is sharing a civic complaint through FixNear: ${shareUrl}`
        );
        return res.status(201).json({
            success: true,
            message: "WhatsApp link generated. FixNear cannot confirm that a message was sent or delivered.",
            notificationId: notification._id,
            shareId: share._id,
            deliveryStatus: "link_generated",
            shareUrl,
            whatsappUrl: whatsappUrl.toString(),
            expiresAt,
        });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).json({ success: false, message: error.message });
        }
        console.error("Failed to create WhatsApp share link:", error);
        return res.status(500).json({
            success: false,
            message: "WhatsApp share link could not be created",
        });
    }
};

export const revokeIssueShare = async (req, res) => {
    try {
        const issue = await getOwnedIssue(req, res);
        if (!issue) return;
        if (!mongoose.isObjectIdOrHexString(req.params.shareId)) {
            return res.status(400).json({ success: false, message: "Invalid share ID" });
        }
        const share = await IssueShare.findOneAndUpdate(
            {
                _id: req.params.shareId,
                issueId: issue._id,
                createdBy: issue.createdBy,
                revokedAt: null,
                expiresAt: { $gt: new Date() },
            },
            { $set: { revokedAt: new Date() } },
            { returnDocument: "after" }
        );
        if (!share) {
            return res.status(404).json({
                success: false,
                message: "Share link not found, expired, or already revoked",
            });
        }
        return res.status(200).json({ success: true, message: "Share link revoked" });
    } catch (error) {
        console.error("Failed to revoke complaint share link:", error);
        return res.status(500).json({ success: false, message: "Share link could not be revoked" });
    }
};

export const getSharedIssue = async (req, res) => {
    const { token } = req.params;
    if (!/^[a-f0-9]{64}$/.test(token)) {
        return res.status(404).json({ success: false, message: "Shared complaint not found or expired" });
    }
    try {
        const tokenHash = createHash("sha256").update(token).digest("hex");
        const share = await IssueShare.findOne({
            tokenHash,
            expiresAt: { $gt: new Date() },
            revokedAt: null,
        }).select("sharedSnapshot expiresAt");
        if (!share) {
            return res.status(404).json({ success: false, message: "Shared complaint not found or expired" });
        }
        return res.status(200).json({
            success: true,
            complaint: share.sharedSnapshot,
            expiresAt: share.expiresAt,
        });
    } catch (error) {
        console.error("Failed to load shared complaint:", error);
        return res.status(500).json({
            success: false,
            message: "Shared complaint is temporarily unavailable",
        });
    }
};
