import { randomBytes } from "node:crypto";
import os from "node:os";
import mongoose from "mongoose";
import EscalationAttempt from "../models/escalation-attempt.model.js";
import EscalationRule from "../models/escalation-rule.model.js";
import Issue from "../models/issue.model.js";
import IssueEscalation from "../models/issue-escalation.model.js";
import Notification from "../models/notification.model.js";
import User from "../models/user.model.js";
import WorkerLock from "../models/worker-lock.model.js";
import { sendEmail } from "../services/email.service.js";
import {
    calculateNextEscalationAt,
    getNextEscalationLevel,
} from "../services/escalation-sla.service.js";
import { lookupRepresentativesForPoint } from "../services/representative-mapping.service.js";

const LOCK_NAME = "automatic-escalation-worker";
const DEFAULT_INTERVAL_MS = 60 * 1000;
const LOCK_LEASE_MS = 2 * 60 * 1000;
const ATTEMPT_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 5 * 60 * 1000;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_RECORDS_PER_CYCLE = 250;
const ACTIVE_ESCALATION_STATUSES = ["active", "overdue", "escalated"];

let isCycleRunningLocally = false;
let isShuttingDown = false;
let activeCyclePromise = null;

const createOwnerId = () =>
    `${os.hostname()}:${process.pid}:${randomBytes(6).toString("hex")}`;

const isWorkerDisabled = () =>
    String(process.env.ESCALATION_WORKER_ENABLED || "")
        .trim()
        .toLowerCase() === "false";

const execLean = (queryOrValue) =>
    queryOrValue && typeof queryOrValue.lean === "function"
        ? queryOrValue.lean()
        : queryOrValue;

const resolveWorkerDeps = (deps = {}) => ({
    IssueModel: deps.IssueModel || Issue,
    IssueEscalationModel: deps.IssueEscalationModel || IssueEscalation,
    EscalationRuleModel: deps.EscalationRuleModel || EscalationRule,
    EscalationAttemptModel: deps.EscalationAttemptModel || EscalationAttempt,
    WorkerLockModel: deps.WorkerLockModel || WorkerLock,
    NotificationModel: deps.NotificationModel || Notification,
    UserModel: deps.UserModel || User,
    sendEmailFn: deps.sendEmailFn || sendEmail,
    lookupRepresentativesFn: deps.lookupRepresentativesFn || lookupRepresentativesForPoint,
    nowFn: deps.nowFn || (() => new Date()),
    attemptLeaseMs: deps.attemptLeaseMs ?? ATTEMPT_LEASE_MS,
    retryBaseMs: deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
    ownerId: deps.ownerId,
});

const computeRetryDelayMs = (attemptCount, retryBaseMs) => {
    const exponent = Math.min(Math.max((attemptCount || 1) - 1, 0), 4);
    return Math.min(MAX_RETRY_BACKOFF_MS, retryBaseMs * 2 ** exponent);
};

const acquireWorkerLock = async (ownerId, WorkerLockModel = WorkerLock) => {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + LOCK_LEASE_MS);

    try {
        const lock = await WorkerLockModel.findOneAndUpdate(
            {
                name: LOCK_NAME,
                $or: [{ lockedUntil: { $lte: now } }, { ownerId }],
            },
            {
                $set: {
                    ownerId,
                    lockedUntil: leaseUntil,
                    expiresAt: leaseUntil,
                },
                $setOnInsert: { name: LOCK_NAME },
            },
            { upsert: true, new: true, runValidators: true }
        );

        return lock?.ownerId === ownerId;
    } catch (error) {
        if (error?.code === 11000) {
            return false;
        }
        throw error;
    }
};

const renewWorkerLock = async (ownerId, WorkerLockModel = WorkerLock) => {
    const leaseUntil = new Date(Date.now() + LOCK_LEASE_MS);
    const result = await WorkerLockModel.updateOne(
        { name: LOCK_NAME, ownerId },
        { $set: { lockedUntil: leaseUntil, expiresAt: leaseUntil } }
    );
    return result.matchedCount > 0;
};

const releaseWorkerLock = async (ownerId, WorkerLockModel = WorkerLock) => {
    try {
        await WorkerLockModel.deleteOne({ name: LOCK_NAME, ownerId });
    } catch (error) {
        console.error("[EscalationWorker] Failed to release distributed lock:", error);
    }
};

const reconcileResolvedEscalation = async (
    escalationId,
    now = new Date(),
    IssueEscalationModel = IssueEscalation
) =>
    IssueEscalationModel.findOneAndUpdate(
        {
            _id: escalationId,
            escalationStatus: { $nin: ["cancelled", "exhausted", "resolved"] },
        },
        {
            $set: {
                escalationStatus: "resolved",
                nextEscalationAt: null,
                resolvedAt: now,
            },
        },
        { new: true, runValidators: true }
    );

const cancelOrphanedEscalation = async (
    escalationId,
    IssueEscalationModel = IssueEscalation
) =>
    IssueEscalationModel.findOneAndUpdate(
        {
            _id: escalationId,
            escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
        },
        {
            $set: {
                escalationStatus: "cancelled",
                nextEscalationAt: null,
            },
        },
        { new: true, runValidators: true }
    );

const markEscalationExhausted = async (
    escalationId,
    expectedLevel,
    IssueEscalationModel = IssueEscalation
) =>
    IssueEscalationModel.findOneAndUpdate(
        {
            _id: escalationId,
            escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
            currentLevel: expectedLevel,
        },
        {
            $set: {
                escalationStatus: "exhausted",
                nextEscalationAt: null,
            },
        },
        { new: true, runValidators: true }
    );

const recordEscalationOutcome = async (
    escalation,
    {
        level,
        officeType = null,
        representativeId = null,
        reason,
        notificationStatus = "failed",
        now = new Date(),
    },
    IssueEscalationModel = IssueEscalation
) => {
    const safeReason = String(reason || "Escalation step failed").trim().slice(0, 500);
    const nextStatus =
        escalation.escalationStatus === "active" &&
        escalation.dueAt &&
        new Date(escalation.dueAt) <= now
            ? "overdue"
            : escalation.escalationStatus;

    const lastHistory = escalation.history?.[escalation.history.length - 1];
    const isDuplicateEntry =
        lastHistory &&
        lastHistory.level === level &&
        lastHistory.notificationStatus === notificationStatus &&
        lastHistory.reason === safeReason;

    const update = {
        ...(nextStatus !== escalation.escalationStatus && {
            $set: { escalationStatus: nextStatus },
        }),
        ...(!isDuplicateEntry && {
            $push: {
                history: {
                    level,
                    officeType,
                    representativeId,
                    escalatedAt: now,
                    reason: safeReason,
                    notificationStatus,
                },
            },
        }),
    };

    if (Object.keys(update).length === 0) {
        return null;
    }

    return IssueEscalationModel.findOneAndUpdate(
        {
            _id: escalation._id,
            escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
            currentLevel: escalation.currentLevel,
        },
        update,
        { new: true, runValidators: true }
    );
};

const selectEligibleRepresentative = (mapping, targetOfficeTypes = []) => {
    if (!mapping || !Array.isArray(mapping.matches) || !Array.isArray(targetOfficeTypes)) {
        return null;
    }

    const candidatesByOffice = new Map();
    for (const group of mapping.matches) {
        if (group.status !== "matched" || !Array.isArray(group.representatives)) {
            continue;
        }
        for (const rep of group.representatives) {
            if (!candidatesByOffice.has(rep.officeType)) {
                candidatesByOffice.set(rep.officeType, []);
            }
            candidatesByOffice.get(rep.officeType).push(rep);
        }
    }

    for (const officeType of targetOfficeTypes) {
        const candidates = candidatesByOffice.get(officeType) || [];
        for (const rep of candidates) {
            const emailContact = rep.officialContacts?.find(
                (contact) =>
                    contact.type === "email" &&
                    typeof contact.value === "string" &&
                    contact.value.trim()
            );
            if (emailContact) {
                return {
                    representative: rep,
                    email: emailContact.value.trim(),
                };
            }
        }
    }

    return null;
};

const sendInAppEscalationNotifications = async (
    { issue, targetLevel, representativeName, officeType },
    { NotificationModel = Notification, UserModel = User } = {}
) => {
    try {
        const docs = [];

        if (issue.createdBy) {
            docs.push({
                userId: issue.createdBy,
                title: issue.title ? `Issue Escalated: ${issue.title}` : "Complaint Escalated",
                message: `Your ${issue.category} complaint has reached SLA Level ${targetLevel.level} and was escalated to ${officeType} (${representativeName}).`,
                type: "general",
                issueId: issue._id,
                read: false,
            });
        }

        const admins = await execLean(UserModel.find({ role: "admin" }).select("_id"));
        for (const admin of admins || []) {
            if (issue.createdBy && String(admin._id) === String(issue.createdBy)) {
                continue;
            }
            docs.push({
                userId: admin._id,
                title: issue.title ? `SLA Escalation: ${issue.title}` : "SLA Escalation Triggered",
                message: `Complaint "${issue.title}" (${issue.category}, ${issue.priority}) auto-escalated to Level ${targetLevel.level} - ${officeType}.`,
                type: "general",
                issueId: issue._id,
                read: false,
            });
        }

        if (docs.length > 0) {
            await NotificationModel.insertMany(docs);
        }
    } catch (error) {
        console.error(
            `[EscalationWorker] Failed to create in-app escalation notifications for issue ${issue._id}:`,
            error
        );
    }
};

const reconcileStaleSendingAttempt = async (
    attempt,
    escalation,
    targetLevel,
    now,
    { EscalationAttemptModel, IssueEscalationModel }
) => {
    const reconciled = await EscalationAttemptModel.findOneAndUpdate(
        {
            _id: attempt._id,
            status: "sending",
            $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
        },
        {
            $set: {
                status: "delivery_unknown",
                ownerId: null,
                leaseExpiresAt: null,
                errorCode: "worker_crashed_while_sending",
                errorMessage:
                    "Previous worker stopped or lease expired while Gmail send was in flight; manual reconciliation required.",
            },
        },
        { new: true, runValidators: true }
    );

    if (!reconciled) {
        return { outcome: "skipped_attempt_contention" };
    }

    await recordEscalationOutcome(
        escalation,
        {
            level: targetLevel.level,
            officeType: attempt.officeType || null,
            representativeId: attempt.representativeId || null,
            reason:
                "Worker stopped while escalation email was in flight (delivery_unknown); manual reconciliation required before retrying.",
            notificationStatus: "pending",
            now,
        },
        IssueEscalationModel
    );

    console.warn(
        `[EscalationWorker] Reconciled stale sending attempt ${attempt._id} (issue ${escalation.issueId}, level ${attempt.level}) as delivery_unknown.`
    );
    return { outcome: "reconciled_stale_sending_as_delivery_unknown" };
};

const reconcileSentAttempt = async (
    { escalation, issue, rule, nextLevel, sentAttempt, representativeName, now },
    deps
) => {
    const {
        IssueEscalationModel,
        EscalationAttemptModel,
        NotificationModel,
        UserModel,
    } = deps;

    if (
        escalation.currentLevel >= sentAttempt.level ||
        !ACTIVE_ESCALATION_STATUSES.includes(escalation.escalationStatus)
    ) {
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: now } }
        );
        return { outcome: "skipped_already_sent" };
    }

    const followingEscalationAt = calculateNextEscalationAt({
        createdAt: issue.createdAt,
        escalationLevels: rule.escalationLevels,
        currentLevel: nextLevel.level,
    });

    const sentTimestamp = sentAttempt.sentAt ? new Date(sentAttempt.sentAt) : now;
    const officeType = sentAttempt.officeType || null;
    const reason = `Auto-escalated to Level ${nextLevel.level} (${officeType || "Representative"}) after ${nextLevel.afterHours}h SLA threshold`;

    const hasSentHistory = escalation.history?.some(
        (entry) =>
            entry.level === nextLevel.level &&
            entry.notificationStatus === "sent"
    );

    let updatedEscalation;
    try {
        updatedEscalation = await IssueEscalationModel.findOneAndUpdate(
            {
                _id: escalation._id,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: escalation.currentLevel,
            },
            {
                $set: {
                    currentLevel: nextLevel.level,
                    assignedRepresentative: sentAttempt.representativeId,
                    escalationStatus: "escalated",
                    lastEscalatedAt: sentTimestamp,
                    nextEscalationAt: followingEscalationAt,
                },
                ...(!hasSentHistory && {
                    $push: {
                        history: {
                            level: nextLevel.level,
                            officeType,
                            representativeId: sentAttempt.representativeId,
                            escalatedAt: sentTimestamp,
                            reason,
                            notificationStatus: "sent",
                        },
                    },
                }),
            },
            { new: true, runValidators: true }
        );
    } catch (error) {
        console.error(
            `[EscalationWorker] Email attempt ${sentAttempt._id} already sent for issue ${issue._id}, but committing IssueEscalation ${escalation._id} failed; preserved sent attempt for reconciliation:`,
            error
        );
        return { outcome: "sent_commit_pending_reconciliation" };
    }

    await EscalationAttemptModel.updateOne(
        { _id: sentAttempt._id, escalationCommitted: false },
        { $set: { escalationCommitted: true, committedAt: now } }
    );

    if (!updatedEscalation) {
        console.warn(
            `[EscalationWorker] State changed concurrently before committing sent attempt ${sentAttempt._id} for issue ${issue._id}.`
        );
        return { outcome: "skipped_concurrent_commit" };
    }

    await sendInAppEscalationNotifications(
        {
            issue,
            targetLevel: nextLevel,
            representativeName: representativeName || officeType || "Representative",
            officeType: officeType || "Representative",
        },
        { NotificationModel, UserModel }
    );

    return { outcome: "escalated", level: nextLevel.level };
};

const inspectExistingAttempt = async (
    existing,
    { escalation, issue, rule, nextLevel, now },
    deps
) => {
    const { EscalationAttemptModel, IssueEscalationModel } = deps;

    if (!existing) {
        return { action: "proceed" };
    }

    if (existing.status === "sent") {
        if (!existing.escalationCommitted) {
            const reconciled = await reconcileSentAttempt(
                { escalation, issue, rule, nextLevel, sentAttempt: existing, now },
                deps
            );
            return { action: "done", result: reconciled };
        }
        return { action: "done", result: { outcome: "skipped_already_sent" } };
    }

    if (existing.status === "delivery_unknown") {
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: existing.officeType || null,
                representativeId: existing.representativeId || null,
                reason:
                    "Escalation email outcome is delivery_unknown; automatic retries halted pending manual reconciliation.",
                notificationStatus: "pending",
                now,
            },
            IssueEscalationModel
        );
        console.warn(
            `[EscalationWorker] Skipping issue ${issue._id} (Level ${nextLevel.level}): attempt ${existing._id} is delivery_unknown and requires manual reconciliation.`
        );
        return { action: "done", result: { outcome: "skipped_delivery_unknown" } };
    }

    if (existing.status === "sending") {
        const isStale =
            !existing.leaseExpiresAt || new Date(existing.leaseExpiresAt) <= now;
        if (!isStale) {
            return { action: "done", result: { outcome: "skipped_attempt_in_progress" } };
        }
        const reconciled = await reconcileStaleSendingAttempt(
            existing,
            escalation,
            nextLevel,
            now,
            { EscalationAttemptModel, IssueEscalationModel }
        );
        return { action: "done", result: reconciled };
    }

    if (existing.status === "reserved") {
        const isStale =
            !existing.leaseExpiresAt || new Date(existing.leaseExpiresAt) <= now;
        if (!isStale) {
            return { action: "done", result: { outcome: "skipped_attempt_reserved" } };
        }
    }

    if (
        existing.status === "failed" &&
        existing.nextRetryAt &&
        new Date(existing.nextRetryAt) > now
    ) {
        return { action: "done", result: { outcome: "skipped_retry_backoff" } };
    }

    return { action: "proceed", existing };
};

const reserveEscalationAttempt = async (
    { escalation, issue, rule, nextLevel, selected, ownerId, now },
    deps
) => {
    const { EscalationAttemptModel, attemptLeaseMs } = deps;
    const leaseExpiresAt = new Date(now.getTime() + attemptLeaseMs);

    try {
        const created = await EscalationAttemptModel.create({
            escalationId: escalation._id,
            issueId: issue._id,
            level: nextLevel.level,
            officeType: selected.representative.officeType,
            representativeId: selected.representative.id,
            recipientEmail: selected.email,
            status: "reserved",
            ownerId,
            leaseExpiresAt,
            reservedAt: now,
            attemptCount: 1,
            escalationCommitted: false,
        });
        return { action: "reserved", attempt: created };
    } catch (error) {
        if (error?.code !== 11000) {
            throw error;
        }
    }

    const existing = await execLean(
        EscalationAttemptModel.findOne({
            escalationId: escalation._id,
            level: nextLevel.level,
        })
    );

    if (!existing) {
        return { action: "done", result: { outcome: "skipped_attempt_contention" } };
    }

    const inspection = await inspectExistingAttempt(
        existing,
        { escalation, issue, rule, nextLevel, now },
        deps
    );
    if (inspection.action === "done") {
        return inspection;
    }

    if (existing.status === "reserved") {
        const reclaimed = await EscalationAttemptModel.findOneAndUpdate(
            {
                _id: existing._id,
                status: "reserved",
                $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
            },
            {
                $set: {
                    ownerId,
                    leaseExpiresAt,
                    reservedAt: now,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    recipientEmail: selected.email,
                },
                $inc: { attemptCount: 1 },
            },
            { new: true, runValidators: true }
        );
        if (!reclaimed) {
            return { action: "done", result: { outcome: "skipped_attempt_contention" } };
        }
        return { action: "reserved", attempt: reclaimed };
    }

    if (existing.status === "failed") {
        const reclaimed = await EscalationAttemptModel.findOneAndUpdate(
            {
                _id: existing._id,
                status: "failed",
                $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
            },
            {
                $set: {
                    status: "reserved",
                    ownerId,
                    leaseExpiresAt,
                    reservedAt: now,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    recipientEmail: selected.email,
                    errorCode: null,
                    errorMessage: null,
                },
                $inc: { attemptCount: 1 },
            },
            { new: true, runValidators: true }
        );
        if (!reclaimed) {
            return { action: "done", result: { outcome: "skipped_attempt_contention" } };
        }
        return { action: "reserved", attempt: reclaimed };
    }

    return { action: "done", result: { outcome: "skipped_attempt_contention" } };
};

export const processEscalationRecord = async (
    escalation,
    nowArg = null,
    customDeps = {}
) => {
    const deps = resolveWorkerDeps(customDeps);
    const {
        IssueModel,
        IssueEscalationModel,
        EscalationRuleModel,
        EscalationAttemptModel,
        sendEmailFn,
        lookupRepresentativesFn,
        attemptLeaseMs,
        retryBaseMs,
    } = deps;
    const now = nowArg || deps.nowFn();
    const ownerId = deps.ownerId || createOwnerId();

    if (
        !escalation ||
        !ACTIVE_ESCALATION_STATUSES.includes(escalation.escalationStatus) ||
        !escalation.nextEscalationAt ||
        new Date(escalation.nextEscalationAt) > now
    ) {
        return { outcome: "skipped_ineligible" };
    }

    const issue = await execLean(IssueModel.findById(escalation.issueId));
    if (!issue) {
        await cancelOrphanedEscalation(escalation._id, IssueEscalationModel);
        console.warn(
            `[EscalationWorker] Cancelled orphaned escalation ${escalation._id}; issue ${escalation.issueId} not found.`
        );
        return { outcome: "cancelled_missing_issue" };
    }

    if (issue.status === "Resolved") {
        await reconcileResolvedEscalation(escalation._id, now, IssueEscalationModel);
        return { outcome: "reconciled_resolved" };
    }

    const rule = await execLean(EscalationRuleModel.findById(escalation.ruleId));
    if (
        !rule ||
        rule.isActive !== true ||
        rule.category !== issue.category ||
        rule.priority !== issue.priority
    ) {
        console.warn(
            `[EscalationWorker] Skipping escalation ${escalation._id}: rule ${escalation.ruleId} is missing, inactive, or does not match issue ${issue._id}.`
        );
        return { outcome: "skipped_invalid_rule" };
    }

    let nextLevel;
    try {
        nextLevel = getNextEscalationLevel({
            escalationLevels: rule.escalationLevels,
            currentLevel: escalation.currentLevel,
        });
    } catch (error) {
        console.error(
            `[EscalationWorker] Invalid escalation rule configuration for rule ${rule._id} (issue ${issue._id}):`,
            error
        );
        return { outcome: "skipped_invalid_level_config" };
    }

    if (!nextLevel) {
        await markEscalationExhausted(
            escalation._id,
            escalation.currentLevel,
            IssueEscalationModel
        );
        console.info(
            `[EscalationWorker] Escalation ${escalation._id} for issue ${issue._id} marked exhausted (no further level above ${escalation.currentLevel}).`
        );
        return { outcome: "exhausted" };
    }

    // Reconcile durable attempts that already completed, stalled mid-send, or are in backoff
    const preExistingAttempt = await execLean(
        EscalationAttemptModel.findOne({
            escalationId: escalation._id,
            level: nextLevel.level,
        })
    );
    const preCheck = await inspectExistingAttempt(
        preExistingAttempt,
        { escalation, issue, rule, nextLevel, now },
        deps
    );
    if (preCheck.action === "done") {
        return preCheck.result;
    }

    const targetOfficeTypes = Array.isArray(nextLevel.targetOfficeTypes)
        ? nextLevel.targetOfficeTypes
        : [];

    if (targetOfficeTypes.length === 0) {
        const reason = `No target office types configured for escalation level ${nextLevel.level}`;
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                reason,
                notificationStatus: "failed",
                now,
            },
            IssueEscalationModel
        );
        console.warn(`[EscalationWorker] Issue ${issue._id}: ${reason}`);
        return { outcome: "failed_no_target_office_types" };
    }

    const coordinates = issue.geoLocation?.coordinates;
    if (
        issue.geoLocation?.type !== "Point" ||
        !Array.isArray(coordinates) ||
        coordinates.length !== 2
    ) {
        const reason = "Complaint lacks map coordinates required for jurisdiction lookup";
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: targetOfficeTypes[0] || null,
                reason,
                notificationStatus: "failed",
                now,
            },
            IssueEscalationModel
        );
        console.warn(`[EscalationWorker] Issue ${issue._id}: ${reason}`);
        return { outcome: "failed_missing_coordinates" };
    }

    let mapping;
    try {
        mapping = await lookupRepresentativesFn({
            longitude: coordinates[0],
            latitude: coordinates[1],
            category: issue.category,
        });
    } catch (error) {
        const reason = `Representative lookup failed: ${error.message || "unknown error"}`;
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: targetOfficeTypes[0] || null,
                reason,
                notificationStatus: "failed",
                now,
            },
            IssueEscalationModel
        );
        console.error(`[EscalationWorker] Lookup error for issue ${issue._id}:`, error);
        return { outcome: "failed_lookup" };
    }

    const selected = selectEligibleRepresentative(mapping, targetOfficeTypes);
    if (!selected) {
        const reason = `No active, verified representative with a verified official email matched target office types: ${targetOfficeTypes.join(", ")}`;
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: targetOfficeTypes[0] || null,
                reason,
                notificationStatus: "failed",
                now,
            },
            IssueEscalationModel
        );
        console.warn(`[EscalationWorker] Issue ${issue._id} (Level ${nextLevel.level}): ${reason}`);
        return { outcome: "failed_no_eligible_representative" };
    }

    // Re-verify issue & escalation state right before reserving attempt
    const [freshIssue, freshEscalation] = await Promise.all([
        execLean(IssueModel.findById(issue._id).select("status")),
        execLean(
            IssueEscalationModel.findOne({
                _id: escalation._id,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: escalation.currentLevel,
            }).select("_id")
        ),
    ]);

    if (!freshIssue || freshIssue.status === "Resolved" || !freshEscalation) {
        if (freshIssue?.status === "Resolved") {
            await reconcileResolvedEscalation(escalation._id, now, IssueEscalationModel);
            return { outcome: "reconciled_resolved" };
        }
        return { outcome: "skipped_state_changed" };
    }

    const reservation = await reserveEscalationAttempt(
        { escalation, issue, rule, nextLevel, selected, ownerId, now },
        deps
    );
    if (reservation.action === "done") {
        return reservation.result;
    }

    const reservedAttempt = reservation.attempt;

    // Re-check issue status immediately before entering sending state
    const issueRightBeforeSend = await execLean(
        IssueModel.findById(issue._id).select("status")
    );
    if (!issueRightBeforeSend || issueRightBeforeSend.status === "Resolved") {
        await EscalationAttemptModel.deleteOne({
            _id: reservedAttempt._id,
            status: "reserved",
            ownerId,
        });
        if (issueRightBeforeSend?.status === "Resolved") {
            await reconcileResolvedEscalation(escalation._id, now, IssueEscalationModel);
            return { outcome: "reconciled_resolved" };
        }
        return { outcome: "skipped_state_changed" };
    }

    const sendingAttempt = await EscalationAttemptModel.findOneAndUpdate(
        {
            _id: reservedAttempt._id,
            status: "reserved",
            ownerId,
        },
        {
            $set: {
                status: "sending",
                sendingStartedAt: now,
                leaseExpiresAt: new Date(now.getTime() + attemptLeaseMs),
            },
        },
        { new: true, runValidators: true }
    );

    if (!sendingAttempt) {
        return { outcome: "skipped_attempt_lost_ownership" };
    }

    let sendResult;
    try {
        sendResult = await sendEmailFn({
            to: selected.email,
            subject: `[FixNear SLA Escalation - Level ${nextLevel.level}] ${issue.category} (${issue.priority})`,
            text: [
                `Hello ${selected.representative.name},`,
                "",
                `A FixNear civic complaint has breached its ${nextLevel.afterHours}-hour SLA threshold and has been automatically escalated to Level ${nextLevel.level} (${selected.representative.officeType}).`,
                "",
                `Title: ${issue.title}`,
                `Category: ${issue.category}`,
                `Priority: ${issue.priority}`,
                `Current Status: ${issue.status}`,
                `Location: ${issue.location}`,
                `SLA Deadline: ${new Date(escalation.dueAt).toISOString()}`,
                "",
                "Please review and take necessary action via the FixNear municipal workflow.",
            ].join("\n"),
        });
    } catch (error) {
        const outcomeUnknown = error?.deliveryOutcomeUnknown === true;
        const safeErrorCode = String(error?.code || (outcomeUnknown ? "gmail_outcome_unknown" : "email_error")).slice(0, 100);
        const safeErrorMessage = String(error?.message || "Escalation email delivery failed").slice(0, 500);

        if (outcomeUnknown) {
            await EscalationAttemptModel.findOneAndUpdate(
                { _id: sendingAttempt._id, status: "sending" },
                {
                    $set: {
                        status: "delivery_unknown",
                        ownerId: null,
                        leaseExpiresAt: null,
                        errorCode: safeErrorCode,
                        errorMessage: safeErrorMessage,
                    },
                },
                { new: true, runValidators: true }
            );

            await recordEscalationOutcome(
                escalation,
                {
                    level: nextLevel.level,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    reason: `Escalation email outcome unknown (${safeErrorCode}); halted automatic retry pending manual reconciliation`,
                    notificationStatus: "pending",
                    now,
                },
                IssueEscalationModel
            );

            console.error(
                `[EscalationWorker] Delivery outcome unknown emailing representative ${selected.representative.id} for issue ${issue._id} (attempt ${sendingAttempt._id}); halted retry for manual reconciliation:`,
                error
            );
            return { outcome: "delivery_unknown" };
        }

        const retryDelayMs = computeRetryDelayMs(
            sendingAttempt.attemptCount || reservedAttempt.attemptCount || 1,
            retryBaseMs
        );
        const nextRetryAt = new Date(now.getTime() + retryDelayMs);

        await EscalationAttemptModel.findOneAndUpdate(
            { _id: sendingAttempt._id, status: "sending" },
            {
                $set: {
                    status: "failed",
                    ownerId: null,
                    leaseExpiresAt: null,
                    errorCode: safeErrorCode,
                    errorMessage: safeErrorMessage,
                    nextRetryAt,
                },
            },
            { new: true, runValidators: true }
        );

        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: selected.representative.officeType,
                representativeId: selected.representative.id,
                reason: `Escalation notification delivery failed (${safeErrorCode})`,
                notificationStatus: "failed",
                now,
            },
            IssueEscalationModel
        );

        console.error(
            `[EscalationWorker] Confirmed failure emailing representative ${selected.representative.id} for issue ${issue._id}; retry scheduled after ${retryDelayMs}ms:`,
            error
        );
        return { outcome: "failed_notification" };
    }

    const sentAt = deps.nowFn();
    const sentAttempt = await EscalationAttemptModel.findOneAndUpdate(
        {
            _id: sendingAttempt._id,
            status: { $in: ["sending", "delivery_unknown"] },
        },
        {
            $set: {
                status: "sent",
                sentAt,
                gmailMessageId: sendResult?.id || null,
                ownerId: null,
                leaseExpiresAt: null,
                errorCode: null,
                errorMessage: null,
                nextRetryAt: null,
            },
        },
        { new: true, runValidators: true }
    );

    if (!sentAttempt) {
        console.error(
            `[EscalationWorker] Critical: sendEmail succeeded for issue ${issue._id}, but failed to persist sent status on attempt ${sendingAttempt._id}.`
        );
        return { outcome: "sent_commit_pending_reconciliation" };
    }

    const commitResult = await reconcileSentAttempt(
        {
            escalation,
            issue,
            rule,
            nextLevel,
            sentAttempt,
            representativeName: selected.representative.name,
            now: sentAt,
        },
        deps
    );

    if (commitResult.outcome === "escalated") {
        console.info(
            `[EscalationWorker] Escalated issue ${issue._id} to Level ${nextLevel.level} (${selected.representative.officeType}: ${selected.representative.id}).`
        );
    }

    return commitResult;
};

const reconcilePendingSentAttempts = async (deps) => {
    const {
        IssueModel,
        IssueEscalationModel,
        EscalationRuleModel,
        EscalationAttemptModel,
        nowFn,
    } = deps;

    const pendingAttempts = await execLean(
        EscalationAttemptModel.find({
            status: "sent",
            escalationCommitted: false,
        }).limit(20)
    );

    for (const attempt of pendingAttempts || []) {
        if (isShuttingDown) {
            break;
        }
        const now = nowFn();
        try {
            const escalation = await execLean(
                IssueEscalationModel.findById(attempt.escalationId)
            );
            if (!escalation) {
                await EscalationAttemptModel.updateOne(
                    { _id: attempt._id },
                    { $set: { escalationCommitted: true, committedAt: now } }
                );
                continue;
            }

            const issue = await execLean(IssueModel.findById(escalation.issueId));
            if (!issue || issue.status === "Resolved") {
                if (issue?.status === "Resolved") {
                    await reconcileResolvedEscalation(
                        escalation._id,
                        now,
                        IssueEscalationModel
                    );
                }
                await EscalationAttemptModel.updateOne(
                    { _id: attempt._id },
                    { $set: { escalationCommitted: true, committedAt: now } }
                );
                continue;
            }

            if (
                escalation.currentLevel >= attempt.level ||
                !ACTIVE_ESCALATION_STATUSES.includes(escalation.escalationStatus)
            ) {
                await EscalationAttemptModel.updateOne(
                    { _id: attempt._id },
                    { $set: { escalationCommitted: true, committedAt: now } }
                );
                continue;
            }

            const rule = await execLean(EscalationRuleModel.findById(escalation.ruleId));
            if (
                !rule ||
                rule.category !== issue.category ||
                rule.priority !== issue.priority
            ) {
                continue;
            }

            const targetLevel = getNextEscalationLevel({
                escalationLevels: rule.escalationLevels,
                currentLevel: escalation.currentLevel,
            });
            if (!targetLevel || targetLevel.level !== attempt.level) {
                continue;
            }

            await reconcileSentAttempt(
                { escalation, issue, rule, nextLevel: targetLevel, sentAttempt: attempt, now },
                deps
            );
        } catch (error) {
            console.error(
                `[EscalationWorker] Failed reconciling sent EscalationAttempt ${attempt._id}:`,
                error
            );
        }
    }
};

export const runAutomaticEscalationCycle = async (
    {
        pageSize = DEFAULT_PAGE_SIZE,
        maxRecords = DEFAULT_MAX_RECORDS_PER_CYCLE,
        ...customDeps
    } = {}
) => {
    const deps = resolveWorkerDeps(customDeps);
    const {
        IssueEscalationModel,
        WorkerLockModel,
        nowFn,
    } = deps;
    const skipDbReadyCheck = Boolean(customDeps.IssueEscalationModel);

    if (isWorkerDisabled()) {
        return { skipped: "disabled" };
    }
    if (!skipDbReadyCheck && mongoose.connection.readyState !== 1) {
        return { skipped: "db_not_connected" };
    }
    if (!skipDbReadyCheck && isCycleRunningLocally) {
        return { skipped: "local_overlap" };
    }

    if (!skipDbReadyCheck) {
        isCycleRunningLocally = true;
    }
    const ownerId = deps.ownerId || createOwnerId();
    const depsWithOwner = { ...deps, ownerId };

    const executeCycle = async () => {
        let lockAcquired = false;
        try {
            lockAcquired = await acquireWorkerLock(ownerId, WorkerLockModel);
            if (!lockAcquired) {
                return { skipped: "distributed_lock_held" };
            }

            await reconcilePendingSentAttempts(depsWithOwner);

            const cycleNow = nowFn();
            const summary = { checked: 0, escalated: 0, exhausted: 0, failed: 0 };
            let cursor = null;

            while (summary.checked < maxRecords && !isShuttingDown) {
                const limit = Math.min(pageSize, maxRecords - summary.checked);
                const query = {
                    escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                    ...(cursor
                        ? {
                            $or: [
                                {
                                    nextEscalationAt: {
                                        $gt: cursor.nextEscalationAt,
                                        $lte: cycleNow,
                                    },
                                },
                                {
                                    nextEscalationAt: cursor.nextEscalationAt,
                                    _id: { $gt: cursor._id },
                                },
                            ],
                        }
                        : {
                            nextEscalationAt: { $ne: null, $lte: cycleNow },
                        }),
                };

                const page = await execLean(
                    IssueEscalationModel.find(query)
                        .sort({ nextEscalationAt: 1, _id: 1 })
                        .limit(limit)
                );

                if (!page || page.length === 0) {
                    break;
                }

                for (const escalation of page) {
                    if (isShuttingDown) {
                        console.info("[EscalationWorker] Shutdown requested; stopping cycle cleanly.");
                        return summary;
                    }

                    const stillLocked = await renewWorkerLock(ownerId, WorkerLockModel);
                    if (!stillLocked) {
                        console.warn("[EscalationWorker] Lost distributed lock mid-cycle; stopping batch safely.");
                        return summary;
                    }

                    summary.checked += 1;
                    try {
                        const result = await processEscalationRecord(
                            escalation,
                            nowFn(),
                            depsWithOwner
                        );
                        if (result.outcome === "escalated") summary.escalated += 1;
                        else if (result.outcome === "exhausted") summary.exhausted += 1;
                        else if (
                            result.outcome?.startsWith("failed_") ||
                            result.outcome === "delivery_unknown"
                        ) {
                            summary.failed += 1;
                        }
                    } catch (recordError) {
                        summary.failed += 1;
                        console.error(
                            `[EscalationWorker] Unexpected error processing escalation ${escalation._id}:`,
                            recordError
                        );
                    }
                }

                const lastItem = page[page.length - 1];
                cursor = {
                    _id: lastItem._id,
                    nextEscalationAt: lastItem.nextEscalationAt,
                };

                if (page.length < limit) {
                    break;
                }
            }

            return summary;
        } catch (error) {
            console.error("[EscalationWorker] Cycle execution failed:", error);
            return { error: error.message };
        } finally {
            if (lockAcquired) {
                await releaseWorkerLock(ownerId, WorkerLockModel);
            }
            if (!skipDbReadyCheck) {
                isCycleRunningLocally = false;
                activeCyclePromise = null;
            }
        }
    };

    const promise = executeCycle();
    if (!skipDbReadyCheck) {
        activeCyclePromise = promise;
    }
    return promise;
};

export const startAutomaticEscalationWorker = ({
    intervalMs = DEFAULT_INTERVAL_MS,
    runOnStart = false,
} = {}) => {
    if (isWorkerDisabled()) {
        console.info("[EscalationWorker] Automatic escalation worker disabled via ESCALATION_WORKER_ENABLED=false.");
        return { stop: async () => {} };
    }

    isShuttingDown = false;
    console.info(`[EscalationWorker] Started with ${intervalMs}ms check interval.`);

    if (runOnStart) {
        void runAutomaticEscalationCycle();
    }

    const timer = setInterval(() => {
        void runAutomaticEscalationCycle();
    }, intervalMs);

    return {
        stop: async () => {
            isShuttingDown = true;
            clearInterval(timer);
            if (activeCyclePromise) {
                await activeCyclePromise.catch(() => {});
            }
            console.info("[EscalationWorker] Stopped gracefully.");
        },
    };
};
