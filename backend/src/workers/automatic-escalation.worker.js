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
    syncIssueEscalationOnMutation,
} from "../services/escalation-sla.service.js";
import { lookupRepresentativesForPoint } from "../services/representative-mapping.service.js";

const parsePositiveIntEnv = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const LOCK_NAME = "automatic-escalation-worker";
const DEFAULT_INTERVAL_MS = 60 * 1000;
const LOCK_LEASE_MS = parsePositiveIntEnv(process.env.ESCALATION_LOCK_LEASE_MS, 45 * 1000);
const ATTEMPT_LEASE_MS = parsePositiveIntEnv(process.env.ESCALATION_ATTEMPT_LEASE_MS, 45 * 1000);
const DEFAULT_SEND_TIMEOUT_MS = parsePositiveIntEnv(process.env.ESCALATION_SEND_TIMEOUT_MS, 15 * 1000);
const DEFAULT_SHUTDOWN_GRACE_MS = parsePositiveIntEnv(process.env.ESCALATION_SHUTDOWN_GRACE_MS, 8 * 1000);
const DEFAULT_RETRY_BASE_MS = 5 * 60 * 1000;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_RECORDS_PER_CYCLE = 250;
const ACTIVE_ESCALATION_STATUSES = ["active", "overdue", "escalated"];

const REQUIRED_WORKER_INDEXES = [
    {
        label: "EscalationAttempt",
        modelKey: "EscalationAttemptModel",
        unique: true,
        keys: [["escalationId", 1], ["level", 1]],
    },
    {
        label: "EscalationAttempt",
        modelKey: "EscalationAttemptModel",
        unique: false,
        keys: [["status", 1], ["escalationCommitted", 1]],
    },
    {
        label: "WorkerLock",
        modelKey: "WorkerLockModel",
        unique: true,
        keys: [["name", 1]],
    },
    {
        label: "WorkerLock",
        modelKey: "WorkerLockModel",
        unique: false,
        expireAfterSeconds: 0,
        keys: [["expiresAt", 1]],
    },
    {
        label: "IssueEscalation",
        modelKey: "IssueEscalationModel",
        unique: true,
        keys: [["issueId", 1]],
    },
    {
        label: "IssueEscalation",
        modelKey: "IssueEscalationModel",
        unique: false,
        keys: [
            ["escalationStatus", 1],
            ["manualReconciliationRequired", 1],
            ["nextRetryAt", 1],
            ["nextEscalationAt", 1],
        ],
    },
    {
        label: "IssueEscalation",
        modelKey: "IssueEscalationModel",
        unique: false,
        keys: [
            ["escalationStatus", 1],
            ["dueAt", 1],
            ["_id", 1],
        ],
    },
    {
        label: "EscalationRule",
        modelKey: "EscalationRuleModel",
        unique: true,
        keys: [["category", 1], ["priority", 1]],
    },
];

let isCycleRunningLocally = false;
let activeCyclePromise = null;
let realIndexesVerified = false;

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

const getEscalationEpoch = (doc) =>
    Number.isInteger(doc?.escalationEpoch) && doc.escalationEpoch >= 1
        ? doc.escalationEpoch
        : 1;

const buildEpochClause = (expectedEpoch) =>
    expectedEpoch === 1
        ? {
            $or: [
                { escalationEpoch: 1 },
                { escalationEpoch: { $exists: false } },
                { escalationEpoch: null },
            ],
        }
        : { escalationEpoch: expectedEpoch };

const resolveWorkerDeps = (deps = {}) => {
    const lockLeaseMs = deps.lockLeaseMs ?? LOCK_LEASE_MS;
    const attemptLeaseMs = deps.attemptLeaseMs ?? ATTEMPT_LEASE_MS;
    const minLeaseMs = Math.min(lockLeaseMs, attemptLeaseMs);
    return {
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
        lockLeaseMs,
        attemptLeaseMs,
        heartbeatIntervalMs:
            deps.heartbeatIntervalMs ?? Math.max(1000, Math.floor(minLeaseMs / 3)),
        sendTimeoutMs: deps.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
        shutdownGraceMs: deps.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
        retryBaseMs: deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
        shouldStopFn: deps.shouldStopFn || (() => false),
        isLockLostFn: deps.isLockLostFn || (() => false),
        ownerId: deps.ownerId,
    };
};

const computeRetryDelayMs = (attemptCount, retryBaseMs) => {
    const exponent = Math.min(Math.max((attemptCount || 1) - 1, 0), 4);
    return Math.min(MAX_RETRY_BACKOFF_MS, retryBaseMs * 2 ** exponent);
};

const countConsecutiveFailuresForLevel = (history = [], level) => {
    let count = 0;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i];
        if (entry?.level === level && entry?.notificationStatus === "failed") {
            count += 1;
        } else if (entry?.level === level) {
            break;
        }
    }
    return count;
};

const acquireWorkerLock = async (
    ownerId,
    WorkerLockModel = WorkerLock,
    nowFn = () => new Date(),
    lockLeaseMs = LOCK_LEASE_MS
) => {
    const now = nowFn();
    const leaseUntil = new Date(now.getTime() + lockLeaseMs);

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
            { upsert: true, returnDocument: "after", runValidators: true }
        );

        return lock?.ownerId === ownerId;
    } catch (error) {
        if (error?.code === 11000) {
            return false;
        }
        throw error;
    }
};

const renewWorkerLock = async (
    ownerId,
    WorkerLockModel = WorkerLock,
    nowFn = () => new Date(),
    lockLeaseMs = LOCK_LEASE_MS
) => {
    const now = nowFn();
    const leaseUntil = new Date(now.getTime() + lockLeaseMs);
    const result = await WorkerLockModel.updateOne(
        {
            name: LOCK_NAME,
            ownerId,
            $or: [{ lockedUntil: null }, { lockedUntil: { $gt: now } }],
        },
        { $set: { lockedUntil: leaseUntil, expiresAt: leaseUntil } }
    );
    return result.matchedCount > 0;
};

const releaseWorkerLock = async (
    ownerId,
    WorkerLockModel = WorkerLock,
    { lockLost = false } = {}
) => {
    if (lockLost) {
        console.warn(
            `[EscalationWorker] Skipping lock release for owner ${ownerId} because lock ownership was already lost.`
        );
        return false;
    }
    try {
        const res = await WorkerLockModel.deleteOne({ name: LOCK_NAME, ownerId });
        return res?.deletedCount > 0;
    } catch (error) {
        console.error("[EscalationWorker] Failed to release distributed lock:", error);
        return false;
    }
};

const startLeaseHeartbeat = ({
    intervalMs,
    onTick,
    onLost,
}) => {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        return { stop: () => {} };
    }

    let stopped = false;
    let ticking = false;

    const timer = setInterval(async () => {
        if (stopped || ticking) {
            return;
        }
        ticking = true;
        try {
            const ok = await onTick();
            if (!ok && !stopped) {
                stopped = true;
                clearInterval(timer);
                onLost?.();
            }
        } catch (error) {
            console.error("[EscalationWorker] Lease heartbeat renewal error:", error);
            if (!stopped) {
                stopped = true;
                clearInterval(timer);
                onLost?.();
            }
        } finally {
            ticking = false;
        }
    }, intervalMs);

    timer.unref?.();

    return {
        stop: () => {
            stopped = true;
            clearInterval(timer);
        },
    };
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
                nextRetryAt: null,
                manualReconciliationRequired: false,
                resolvedAt: now,
            },
        },
        { returnDocument: "after", runValidators: true }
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
                nextRetryAt: null,
                manualReconciliationRequired: false,
            },
        },
        { returnDocument: "after", runValidators: true }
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
                nextRetryAt: null,
                manualReconciliationRequired: false,
            },
        },
        { returnDocument: "after", runValidators: true }
    );

const recordEscalationOutcome = async (
    escalation,
    {
        level,
        officeType = null,
        representativeId = null,
        reason,
        notificationStatus = "failed",
        nextRetryAt,
        manualReconciliationRequired,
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

    const setFields = {
        ...(nextStatus !== escalation.escalationStatus && {
            escalationStatus: nextStatus,
        }),
        ...(nextRetryAt !== undefined && { nextRetryAt }),
        ...(manualReconciliationRequired !== undefined && {
            manualReconciliationRequired,
        }),
    };

    const update = {
        ...(Object.keys(setFields).length > 0 && { $set: setFields }),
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
        { returnDocument: "after", runValidators: true }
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

const sendEscalationEmailWithTimeout = async ({
    sendEmailFn,
    payload,
    sendTimeoutMs,
    abortController,
}) => {
    let timer;
    let timedOut = false;

    const createTimeoutError = () => {
        const err = new Error(`Gmail request timed out after ${sendTimeoutMs}ms`);
        err.code = "gmail_request_timeout";
        err.name = "TimeoutError";
        err.deliveryOutcomeUnknown = true;
        return err;
    };

    try {
        const sendPromise = Promise.resolve().then(() =>
            sendEmailFn({
                ...payload,
                timeoutMs: sendTimeoutMs,
                signal: abortController.signal,
            })
        );

        if (!Number.isFinite(sendTimeoutMs) || sendTimeoutMs <= 0) {
            return await sendPromise;
        }

        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true;
                const timeoutError = createTimeoutError();
                // Trigger real transport abort when supported; caller treats any timeout as delivery_unknown
                abortController.abort(timeoutError);
                reject(timeoutError);
            }, sendTimeoutMs);
        });

        // Capture late response diagnostics without altering already-recorded delivery_unknown state
        sendPromise.then(
            (lateResult) => {
                if (timedOut) {
                    console.warn(
                        `[EscalationWorker] Late Gmail response arrived after ${sendTimeoutMs}ms timeout for ${payload?.to || "recipient"} (gmailMessageId=${lateResult?.id || "none"}); kept delivery_unknown intact for manual reconciliation.`
                    );
                }
            },
            () => {}
        );

        return await Promise.race([sendPromise, timeoutPromise]);
    } catch (error) {
        if (timedOut || abortController.signal.aborted) {
            if (error?.deliveryOutcomeUnknown !== true) {
                const uncertainError = new Error(
                    error?.message || "Escalation email aborted or timed out"
                );
                uncertainError.code = error?.code || "gmail_request_timeout";
                uncertainError.deliveryOutcomeUnknown = true;
                throw uncertainError;
            }
        }
        throw error;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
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
            ownerId: attempt.ownerId ?? null,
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
        { returnDocument: "after", runValidators: true }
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
            nextRetryAt: null,
            manualReconciliationRequired: true,
            now,
        },
        IssueEscalationModel
    );

    console.warn(
        `[EscalationWorker] Reconciled stale sending attempt ${attempt._id} (issue ${escalation.issueId}, level ${attempt.level}) as delivery_unknown.`
    );
    return { outcome: "reconciled_stale_sending_as_delivery_unknown" };
};

export const reconcileSentAttempt = async (
    { escalation, issue, rule, nextLevel, sentAttempt, representativeName, now },
    customDeps = {}
) => {
    const deps = resolveWorkerDeps(customDeps);
    const {
        IssueModel,
        IssueEscalationModel,
        EscalationRuleModel,
        EscalationAttemptModel,
        NotificationModel,
        UserModel,
    } = deps;
    const effectiveNow = now || deps.nowFn();
    const escalationId = escalation?._id || sentAttempt?.escalationId;

    if (!sentAttempt || !escalationId) {
        return { outcome: "skipped_missing_reconciliation_context" };
    }

    const latestEscalation = await execLean(
        IssueEscalationModel.findById(escalationId)
    );
    if (!latestEscalation) {
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        return { outcome: "skipped_missing_escalation" };
    }

    const latestIssue = await execLean(
        IssueModel.findById(latestEscalation.issueId)
    );
    if (!latestIssue) {
        await cancelOrphanedEscalation(latestEscalation._id, IssueEscalationModel);
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        console.warn(
            `[EscalationWorker] Cancelled orphaned escalation ${latestEscalation._id} during reconciliation; issue ${latestEscalation.issueId} not found.`
        );
        return { outcome: "cancelled_missing_issue" };
    }

    if (latestIssue.status === "Resolved") {
        await reconcileResolvedEscalation(
            latestEscalation._id,
            effectiveNow,
            IssueEscalationModel
        );
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        return { outcome: "reconciled_resolved" };
    }

    if (
        !ACTIVE_ESCALATION_STATUSES.includes(latestEscalation.escalationStatus) ||
        latestEscalation.currentLevel >= sentAttempt.level
    ) {
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        return { outcome: "skipped_already_sent" };
    }

    const latestRule =
        latestEscalation.ruleId
            ? await execLean(EscalationRuleModel.findById(latestEscalation.ruleId))
            : null;

    const latestEpoch = getEscalationEpoch(latestEscalation);
    const attemptEpoch = getEscalationEpoch(sentAttempt);
    const expectedAttemptRuleId = sentAttempt.ruleId || rule?._id || null;
    const ruleIdMismatch =
        Boolean(expectedAttemptRuleId) &&
        String(expectedAttemptRuleId) !== String(latestEscalation.ruleId);

    if (
        !latestRule ||
        latestRule.category !== latestIssue.category ||
        latestRule.priority !== latestIssue.priority ||
        ruleIdMismatch ||
        (sentAttempt.escalationEpoch != null && attemptEpoch !== latestEpoch)
    ) {
        const staleReason =
            sentAttempt.escalationEpoch != null && attemptEpoch !== latestEpoch
                ? `Ignored stale sent attempt at Level ${sentAttempt.level} from prior epoch ${attemptEpoch} (current epoch ${latestEpoch}); manual review required before re-escalating.`
                : `Ignored stale sent attempt at Level ${sentAttempt.level} from superseded/missing rule ${expectedAttemptRuleId || latestEscalation.ruleId}; manual review required before advancing.`;

        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        await recordEscalationOutcome(
            latestEscalation,
            {
                level: sentAttempt.level,
                officeType: sentAttempt.officeType || null,
                representativeId: sentAttempt.representativeId || null,
                reason: staleReason,
                notificationStatus: "pending",
                nextRetryAt: null,
                manualReconciliationRequired: true,
                now: effectiveNow,
            },
            IssueEscalationModel
        );
        console.warn(
            `[EscalationWorker] ${staleReason} (issue ${latestIssue._id}, attempt ${sentAttempt._id})`
        );
        return {
            outcome:
                sentAttempt.escalationEpoch != null && attemptEpoch !== latestEpoch
                    ? "skipped_stale_epoch_mismatch"
                    : "skipped_stale_rule_mismatch",
        };
    }

    const effectiveNextLevel = getNextEscalationLevel({
        escalationLevels: latestRule.escalationLevels,
        currentLevel: latestEscalation.currentLevel,
    });

    if (!effectiveNextLevel || effectiveNextLevel.level !== sentAttempt.level) {
        const levelMismatchReason = `Ignored stale sent attempt at Level ${sentAttempt.level}: level no longer matches next eligible level for issue ${latestIssue._id}; manual review required.`;
        await EscalationAttemptModel.updateOne(
            { _id: sentAttempt._id, escalationCommitted: false },
            { $set: { escalationCommitted: true, committedAt: effectiveNow } }
        );
        await recordEscalationOutcome(
            latestEscalation,
            {
                level: sentAttempt.level,
                officeType: sentAttempt.officeType || null,
                representativeId: sentAttempt.representativeId || null,
                reason: levelMismatchReason,
                notificationStatus: "pending",
                nextRetryAt: null,
                manualReconciliationRequired: true,
                now: effectiveNow,
            },
            IssueEscalationModel
        );
        console.warn(`[EscalationWorker] ${levelMismatchReason}`);
        return { outcome: "skipped_stale_level_mismatch" };
    }

    const followingEscalationAt = calculateNextEscalationAt({
        createdAt: latestEscalation.scheduleAnchorAt || latestIssue.createdAt,
        escalationLevels: latestRule.escalationLevels,
        currentLevel: sentAttempt.level,
    });

    const sentTimestamp = sentAttempt.sentAt ? new Date(sentAttempt.sentAt) : effectiveNow;
    const officeType = sentAttempt.officeType || null;
    const reason = `Auto-escalated to Level ${sentAttempt.level} (${officeType || "Representative"}) after ${effectiveNextLevel.afterHours}h SLA threshold`;

    const hasSentHistory = latestEscalation.history?.some(
        (entry) =>
            entry.level === sentAttempt.level &&
            entry.notificationStatus === "sent"
    );

    const nextStatus = followingEscalationAt === null ? "exhausted" : "escalated";

    let updatedEscalation;
    try {
        updatedEscalation = await IssueEscalationModel.findOneAndUpdate(
            {
                _id: latestEscalation._id,
                ruleId: latestEscalation.ruleId,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: { $lt: sentAttempt.level },
                ...buildEpochClause(latestEpoch),
            },
            {
                $set: {
                    currentLevel: sentAttempt.level,
                    assignedRepresentative: sentAttempt.representativeId,
                    escalationStatus: nextStatus,
                    lastEscalatedAt: sentTimestamp,
                    nextEscalationAt: followingEscalationAt,
                    nextRetryAt: null,
                    manualReconciliationRequired: false,
                },
                ...(!hasSentHistory && {
                    $push: {
                        history: {
                            level: sentAttempt.level,
                            officeType,
                            representativeId: sentAttempt.representativeId,
                            escalatedAt: sentTimestamp,
                            reason,
                            notificationStatus: "sent",
                        },
                    },
                }),
            },
            { returnDocument: "after", runValidators: true }
        );
    } catch (error) {
        console.error(
            `[EscalationWorker] Email attempt ${sentAttempt._id} already sent for issue ${latestIssue._id}, but committing IssueEscalation ${latestEscalation._id} failed; preserved sent attempt for reconciliation:`,
            error
        );
        return { outcome: "sent_commit_pending_reconciliation" };
    }

    if (!updatedEscalation) {
        const [afterEscalation, afterIssue] = await Promise.all([
            execLean(IssueEscalationModel.findById(latestEscalation._id)),
            execLean(IssueModel.findById(latestEscalation.issueId)),
        ]);

        if (!afterIssue) {
            if (afterEscalation) {
                await cancelOrphanedEscalation(afterEscalation._id, IssueEscalationModel);
            }
            await EscalationAttemptModel.updateOne(
                { _id: sentAttempt._id, escalationCommitted: false },
                { $set: { escalationCommitted: true, committedAt: effectiveNow } }
            );
            return { outcome: "cancelled_missing_issue" };
        }

        if (afterIssue.status === "Resolved") {
            if (afterEscalation) {
                await reconcileResolvedEscalation(
                    afterEscalation._id,
                    effectiveNow,
                    IssueEscalationModel
                );
            }
            await EscalationAttemptModel.updateOne(
                { _id: sentAttempt._id, escalationCommitted: false },
                { $set: { escalationCommitted: true, committedAt: effectiveNow } }
            );
            return { outcome: "reconciled_resolved" };
        }

        if (
            !afterEscalation ||
            !ACTIVE_ESCALATION_STATUSES.includes(afterEscalation.escalationStatus) ||
            afterEscalation.currentLevel >= sentAttempt.level
        ) {
            await EscalationAttemptModel.updateOne(
                { _id: sentAttempt._id, escalationCommitted: false },
                { $set: { escalationCommitted: true, committedAt: effectiveNow } }
            );
            console.warn(
                `[EscalationWorker] Concurrent state change superseded sent attempt ${sentAttempt._id} for issue ${afterIssue._id}.`
            );
            return { outcome: "skipped_concurrent_commit" };
        }

        console.warn(
            `[EscalationWorker] Reconciliation for sent attempt ${sentAttempt._id} did not commit cleanly; will retry reconciliation.`
        );
        return { outcome: "sent_commit_pending_reconciliation" };
    }

    await EscalationAttemptModel.updateOne(
        { _id: sentAttempt._id, escalationCommitted: false },
        { $set: { escalationCommitted: true, committedAt: effectiveNow } }
    );

    await sendInAppEscalationNotifications(
        {
            issue: latestIssue,
            targetLevel: effectiveNextLevel,
            representativeName: representativeName || officeType || "Representative",
            officeType: officeType || "Representative",
        },
        { NotificationModel, UserModel }
    );

    return {
        outcome: nextStatus,
        level: sentAttempt.level,
    };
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
        const staleRuleOrEpochConflict =
            (existing.ruleId && String(existing.ruleId) !== String(rule._id)) ||
            (existing.escalationEpoch != null &&
                getEscalationEpoch(existing) !== getEscalationEpoch(escalation));
        if (staleRuleOrEpochConflict) {
            await recordEscalationOutcome(
                escalation,
                {
                    level: nextLevel.level,
                    officeType: existing.officeType || null,
                    representativeId: existing.representativeId || null,
                    reason:
                        `Level ${nextLevel.level} already has a sent attempt from an earlier rule or epoch; paused to prevent duplicate email or silent skip.`,
                    notificationStatus: "pending",
                    nextRetryAt: null,
                    manualReconciliationRequired: true,
                    now,
                },
                IssueEscalationModel
            );
            return { action: "done", result: { outcome: "skipped_stale_attempt_conflict" } };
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
                nextRetryAt: null,
                manualReconciliationRequired: true,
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

    const sameRule =
        !existing.ruleId || String(existing.ruleId) === String(rule._id);
    const sameEpoch = getEscalationEpoch(existing) === getEscalationEpoch(escalation);

    if (
        existing.status === "failed" &&
        sameRule &&
        sameEpoch &&
        existing.nextRetryAt &&
        new Date(existing.nextRetryAt) > now
    ) {
        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: existing.officeType || null,
                representativeId: existing.representativeId || null,
                reason: `Escalation notification delivery failed (${existing.errorCode || "email_error"})`,
                notificationStatus: "failed",
                nextRetryAt: new Date(existing.nextRetryAt),
                now,
            },
            IssueEscalationModel
        );
        return { action: "done", result: { outcome: "skipped_retry_backoff" } };
    }

    return {
        action: "proceed",
        existing,
        resetAttemptCount: existing.status === "failed" && (!sameRule || !sameEpoch),
    };
};

const reserveEscalationAttempt = async (
    { escalation, issue, rule, nextLevel, selected, ownerId },
    deps
) => {
    const { EscalationAttemptModel, attemptLeaseMs, nowFn } = deps;
    const reserveNow = nowFn();
    const leaseExpiresAt = new Date(reserveNow.getTime() + attemptLeaseMs);
    const currentEpoch = getEscalationEpoch(escalation);

    try {
        const created = await EscalationAttemptModel.create({
            escalationId: escalation._id,
            ruleId: rule._id,
            escalationEpoch: currentEpoch,
            issueId: issue._id,
            level: nextLevel.level,
            officeType: selected.representative.officeType,
            representativeId: selected.representative.id,
            recipientEmail: selected.email,
            status: "reserved",
            ownerId,
            leaseExpiresAt,
            reservedAt: reserveNow,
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

    const inspectNow = nowFn();
    const inspection = await inspectExistingAttempt(
        existing,
        { escalation, issue, rule, nextLevel, now: inspectNow },
        deps
    );
    if (inspection.action === "done") {
        return inspection;
    }

    if (existing.status === "reserved") {
        const reclaimNow = nowFn();
        const reclaimedLeaseUntil = new Date(reclaimNow.getTime() + attemptLeaseMs);
        const reclaimed = await EscalationAttemptModel.findOneAndUpdate(
            {
                _id: existing._id,
                status: "reserved",
                ownerId: existing.ownerId ?? null,
                $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: reclaimNow } }],
            },
            {
                $set: {
                    ruleId: rule._id,
                    escalationEpoch: currentEpoch,
                    ownerId,
                    leaseExpiresAt: reclaimedLeaseUntil,
                    reservedAt: reclaimNow,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    recipientEmail: selected.email,
                },
                $inc: { attemptCount: 1 },
            },
            { returnDocument: "after", runValidators: true }
        );
        if (!reclaimed) {
            return { action: "done", result: { outcome: "skipped_attempt_contention" } };
        }
        return { action: "reserved", attempt: reclaimed };
    }

    if (existing.status === "failed") {
        const retryNow = nowFn();
        const retryLeaseUntil = new Date(retryNow.getTime() + attemptLeaseMs);
        const enforceRetryDelay = !inspection.resetAttemptCount;
        const reclaimed = await EscalationAttemptModel.findOneAndUpdate(
            {
                _id: existing._id,
                status: "failed",
                ownerId: existing.ownerId ?? null,
                ...(enforceRetryDelay && {
                    $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: retryNow } }],
                }),
            },
            {
                $set: {
                    status: "reserved",
                    ruleId: rule._id,
                    escalationEpoch: currentEpoch,
                    ownerId,
                    leaseExpiresAt: retryLeaseUntil,
                    reservedAt: retryNow,
                    nextRetryAt: null,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    recipientEmail: selected.email,
                    errorCode: null,
                    errorMessage: null,
                    ...(inspection.resetAttemptCount && { attemptCount: 1 }),
                },
                ...(!inspection.resetAttemptCount && { $inc: { attemptCount: 1 } }),
            },
            { returnDocument: "after", runValidators: true }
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
        heartbeatIntervalMs,
        sendTimeoutMs,
        retryBaseMs,
        shouldStopFn,
        isLockLostFn,
    } = deps;
    const now = nowArg || deps.nowFn();
    const ownerId = deps.ownerId || createOwnerId();

    if (isLockLostFn()) {
        return { outcome: "skipped_lock_lost" };
    }

    if (
        !escalation ||
        !ACTIVE_ESCALATION_STATUSES.includes(escalation.escalationStatus) ||
        escalation.manualReconciliationRequired === true ||
        !escalation.nextEscalationAt ||
        new Date(escalation.nextEscalationAt) > now
    ) {
        return { outcome: "skipped_ineligible" };
    }

    if (escalation.nextRetryAt && new Date(escalation.nextRetryAt) > now) {
        return { outcome: "skipped_retry_backoff" };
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
            `[EscalationWorker] Escalation ${escalation._id} rule ${escalation.ruleId} is missing, inactive, or does not match issue ${issue._id}; attempting rule resync.`
        );
        try {
            if (typeof EscalationRuleModel?.findOne === "function") {
                const resynced = await syncIssueEscalationOnMutation(issue, {
                    forceRuleSync: true,
                    IssueEscalationModel,
                    EscalationRuleModel,
                    EscalationAttemptModel,
                    now,
                });
                if (resynced?.escalationStatus === "cancelled") {
                    return { outcome: "cancelled_missing_rule" };
                }
                if (resynced?.escalationStatus === "exhausted") {
                    return { outcome: "exhausted" };
                }
                if (
                    resynced &&
                    resynced.ruleId &&
                    String(resynced.ruleId) !== String(escalation.ruleId)
                ) {
                    return { outcome: "resynced_rule" };
                }
            }
        } catch (resyncError) {
            console.error(
                `[EscalationWorker] Failed resyncing rule for escalation ${escalation._id}:`,
                resyncError
            );
        }

        const invalidBackoffAt = new Date(
            deps.nowFn().getTime() +
                computeRetryDelayMs(
                    countConsecutiveFailuresForLevel(
                        escalation.history,
                        escalation.currentLevel || 0
                    ) + 1,
                    retryBaseMs
                )
        );
        await recordEscalationOutcome(
            escalation,
            {
                level: escalation.currentLevel || 0,
                reason: `Escalation rule ${escalation.ruleId} unavailable or mismatched; backed off cleanly`,
                notificationStatus: "failed",
                nextRetryAt: invalidBackoffAt,
                now: deps.nowFn(),
            },
            IssueEscalationModel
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
        const configBackoffAt = new Date(
            deps.nowFn().getTime() +
                computeRetryDelayMs(
                    countConsecutiveFailuresForLevel(
                        escalation.history,
                        escalation.currentLevel || 0
                    ) + 1,
                    retryBaseMs
                )
        );
        await recordEscalationOutcome(
            escalation,
            {
                level: escalation.currentLevel || 0,
                reason: `Invalid escalation level configuration for rule ${rule._id}; backed off safely`,
                notificationStatus: "failed",
                nextRetryAt: configBackoffAt,
                now: deps.nowFn(),
            },
            IssueEscalationModel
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

    const priorFailuresForLevel = countConsecutiveFailuresForLevel(
        escalation.history,
        nextLevel.level
    );
    const preSendRetryAt = () =>
        new Date(
            deps.nowFn().getTime() +
                computeRetryDelayMs(priorFailuresForLevel + 1, retryBaseMs)
        );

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
                nextRetryAt: preSendRetryAt(),
                now: deps.nowFn(),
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
                nextRetryAt: preSendRetryAt(),
                now: deps.nowFn(),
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
                nextRetryAt: preSendRetryAt(),
                now: deps.nowFn(),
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
                nextRetryAt: preSendRetryAt(),
                now: deps.nowFn(),
            },
            IssueEscalationModel
        );
        console.warn(`[EscalationWorker] Issue ${issue._id} (Level ${nextLevel.level}): ${reason}`);
        return { outcome: "failed_no_eligible_representative" };
    }

    if (shouldStopFn()) {
        return { outcome: "skipped_shutting_down" };
    }
    if (isLockLostFn()) {
        return { outcome: "skipped_lock_lost" };
    }

    const expectedEpoch = getEscalationEpoch(escalation);

    // Re-verify issue, escalation, epoch, and rule consistency right before reserving attempt
    const [freshIssue, freshEscalation, freshRule] = await Promise.all([
        execLean(IssueModel.findById(issue._id).select("status category priority")),
        execLean(
            IssueEscalationModel.findOne({
                _id: escalation._id,
                ruleId: escalation.ruleId,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: escalation.currentLevel,
                ...buildEpochClause(expectedEpoch),
            }).select("_id ruleId")
        ),
        execLean(EscalationRuleModel.findById(escalation.ruleId)),
    ]);

    if (
        !freshIssue ||
        freshIssue.status === "Resolved" ||
        !freshEscalation ||
        !freshRule ||
        freshRule.isActive !== true ||
        freshIssue.category !== freshRule.category ||
        freshIssue.priority !== freshRule.priority
    ) {
        if (freshIssue?.status === "Resolved") {
            await reconcileResolvedEscalation(escalation._id, deps.nowFn(), IssueEscalationModel);
            return { outcome: "reconciled_resolved" };
        }
        return { outcome: "skipped_state_changed" };
    }

    const reservation = await reserveEscalationAttempt(
        { escalation, issue, rule, nextLevel, selected, ownerId },
        deps
    );
    if (reservation.action === "done") {
        return reservation.result;
    }

    const reservedAttempt = reservation.attempt;

    if (shouldStopFn() || isLockLostFn()) {
        await EscalationAttemptModel.deleteOne({
            _id: reservedAttempt._id,
            status: "reserved",
            ownerId,
        });
        return {
            outcome: shouldStopFn() ? "skipped_shutting_down" : "skipped_lock_lost",
        };
    }

    // Re-check issue, escalation, rule, and epoch immediately before entering sending state
    const [issueRightBeforeSend, escRightBeforeSend, ruleRightBeforeSend] = await Promise.all([
        execLean(IssueModel.findById(issue._id).select("status category priority")),
        execLean(
            IssueEscalationModel.findOne({
                _id: escalation._id,
                ruleId: escalation.ruleId,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: escalation.currentLevel,
                ...buildEpochClause(expectedEpoch),
            }).select("_id ruleId")
        ),
        execLean(EscalationRuleModel.findById(escalation.ruleId)),
    ]);

    if (
        !issueRightBeforeSend ||
        issueRightBeforeSend.status === "Resolved" ||
        !escRightBeforeSend ||
        !ruleRightBeforeSend ||
        ruleRightBeforeSend.isActive !== true ||
        issueRightBeforeSend.category !== ruleRightBeforeSend.category ||
        issueRightBeforeSend.priority !== ruleRightBeforeSend.priority
    ) {
        await EscalationAttemptModel.deleteOne({
            _id: reservedAttempt._id,
            status: "reserved",
            ownerId,
        });
        if (issueRightBeforeSend?.status === "Resolved") {
            await reconcileResolvedEscalation(escalation._id, deps.nowFn(), IssueEscalationModel);
            return { outcome: "reconciled_resolved" };
        }
        return { outcome: "skipped_state_changed" };
    }

    const sendStartNow = deps.nowFn();
    const sendingAttempt = await EscalationAttemptModel.findOneAndUpdate(
        {
            _id: reservedAttempt._id,
            status: "reserved",
            ownerId,
            $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $gt: sendStartNow } }],
        },
        {
            $set: {
                status: "sending",
                sendingStartedAt: sendStartNow,
                leaseExpiresAt: new Date(sendStartNow.getTime() + attemptLeaseMs),
            },
        },
        { returnDocument: "after", runValidators: true }
    );

    if (!sendingAttempt) {
        return { outcome: "skipped_attempt_lost_ownership" };
    }

    const emailAbortController = new AbortController();
    let attemptLeaseLost = false;

    const attemptHeartbeat = startLeaseHeartbeat({
        intervalMs: heartbeatIntervalMs,
        onTick: async () => {
            const renewNow = deps.nowFn();
            const renewed = await EscalationAttemptModel.findOneAndUpdate(
                {
                    _id: sendingAttempt._id,
                    status: "sending",
                    ownerId,
                },
                {
                    $set: {
                        leaseExpiresAt: new Date(renewNow.getTime() + attemptLeaseMs),
                    },
                },
                { returnDocument: "after" }
            );
            return Boolean(renewed);
        },
        onLost: () => {
            attemptLeaseLost = true;
            const lostErr = new Error("Attempt lease ownership lost while sending");
            lostErr.code = "attempt_lease_lost";
            lostErr.deliveryOutcomeUnknown = true;
            emailAbortController.abort(lostErr);
        },
    });

    let sendResult;
    try {
        sendResult = await sendEscalationEmailWithTimeout({
            sendEmailFn,
            sendTimeoutMs,
            abortController: emailAbortController,
            payload: {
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
            },
        });
    } catch (error) {
        attemptHeartbeat.stop();
        const failNow = deps.nowFn();

        if (attemptLeaseLost) {
            const lostAttempt = await EscalationAttemptModel.findOneAndUpdate(
                { _id: sendingAttempt._id, status: "sending", ownerId },
                {
                    $set: {
                        status: "delivery_unknown",
                        ownerId: null,
                        leaseExpiresAt: null,
                        nextRetryAt: null,
                        errorCode: "attempt_lease_lost",
                        errorMessage:
                            "Attempt lease heartbeat failed while Gmail send was in flight; manual reconciliation required.",
                    },
                },
                { returnDocument: "after", runValidators: true }
            );
            if (!lostAttempt) {
                console.error(
                    `[EscalationWorker] Lost ownership of attempt ${sendingAttempt._id} during email send; leaving foreign state untouched.`
                );
                return { outcome: "skipped_attempt_lost_ownership" };
            }

            await recordEscalationOutcome(
                escalation,
                {
                    level: nextLevel.level,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    reason:
                        "Attempt lease heartbeat lost while Gmail send was in flight (delivery_unknown); halted automatic retry pending manual reconciliation",
                    notificationStatus: "pending",
                    nextRetryAt: null,
                    manualReconciliationRequired: true,
                    now: failNow,
                },
                IssueEscalationModel
            );
            console.error(
                `[EscalationWorker] Attempt lease lost for attempt ${sendingAttempt._id} (issue ${issue._id}); marked delivery_unknown and halted retries.`
            );
            return { outcome: "delivery_unknown" };
        }

        const outcomeUnknown = error?.deliveryOutcomeUnknown === true;
        const safeErrorCode = String(
            error?.code || (outcomeUnknown ? "gmail_outcome_unknown" : "email_error")
        ).slice(0, 100);
        const safeErrorMessage = String(
            error?.message || "Escalation email delivery failed"
        ).slice(0, 500);

        if (outcomeUnknown) {
            const unknownAttempt = await EscalationAttemptModel.findOneAndUpdate(
                { _id: sendingAttempt._id, status: "sending", ownerId },
                {
                    $set: {
                        status: "delivery_unknown",
                        ownerId: null,
                        leaseExpiresAt: null,
                        errorCode: safeErrorCode,
                        errorMessage: safeErrorMessage,
                        nextRetryAt: null,
                    },
                },
                { returnDocument: "after", runValidators: true }
            );

            if (!unknownAttempt) {
                return { outcome: "skipped_attempt_lost_ownership" };
            }

            await recordEscalationOutcome(
                escalation,
                {
                    level: nextLevel.level,
                    officeType: selected.representative.officeType,
                    representativeId: selected.representative.id,
                    reason: `Escalation email outcome unknown (${safeErrorCode}); halted automatic retry pending manual reconciliation`,
                    notificationStatus: "pending",
                    nextRetryAt: null,
                    manualReconciliationRequired: true,
                    now: failNow,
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
        const nextRetryAt = new Date(failNow.getTime() + retryDelayMs);

        const failedAttempt = await EscalationAttemptModel.findOneAndUpdate(
            { _id: sendingAttempt._id, status: "sending", ownerId },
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
            { returnDocument: "after", runValidators: true }
        );

        if (!failedAttempt) {
            return { outcome: "skipped_attempt_lost_ownership" };
        }

        await recordEscalationOutcome(
            escalation,
            {
                level: nextLevel.level,
                officeType: selected.representative.officeType,
                representativeId: selected.representative.id,
                reason: `Escalation notification delivery failed (${safeErrorCode})`,
                notificationStatus: "failed",
                nextRetryAt,
                now: failNow,
            },
            IssueEscalationModel
        );

        console.error(
            `[EscalationWorker] Confirmed failure emailing representative ${selected.representative.id} for issue ${issue._id}; retry scheduled after ${retryDelayMs}ms:`,
            error
        );
        return { outcome: "failed_notification" };
    } finally {
        attemptHeartbeat.stop();
    }

    const sentAt = deps.nowFn();
    const sentAttempt = await EscalationAttemptModel.findOneAndUpdate(
        {
            _id: sendingAttempt._id,
            status: "sending",
            ownerId,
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
        { returnDocument: "after", runValidators: true }
    );

    if (!sentAttempt) {
        console.error(
            `[EscalationWorker] Critical: sendEmail succeeded for issue ${issue._id}, but attempt ${sendingAttempt._id} was no longer owned/sending for owner ${ownerId}.`
        );
        return { outcome: "skipped_attempt_lost_ownership" };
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

    if (commitResult.outcome === "escalated" || commitResult.outcome === "exhausted") {
        console.info(
            `[EscalationWorker] Escalated issue ${issue._id} to Level ${nextLevel.level} (${selected.representative.officeType}: ${selected.representative.id})${commitResult.outcome === "exhausted" ? " [final level exhausted]" : ""}.`
        );
    }

    return commitResult;
};

const reconcilePendingSentAttempts = async (deps, lockState = { lost: false }) => {
    const {
        IssueModel,
        IssueEscalationModel,
        EscalationRuleModel,
        EscalationAttemptModel,
        WorkerLockModel,
        lockLeaseMs,
        nowFn,
        shouldStopFn,
        ownerId,
    } = deps;

    const pendingAttempts = await execLean(
        EscalationAttemptModel.find({
            status: "sent",
            escalationCommitted: false,
        }).limit(20)
    );

    for (const attempt of pendingAttempts || []) {
        if (shouldStopFn() || lockState.lost) {
            break;
        }

        const stillLocked = await renewWorkerLock(
            ownerId,
            WorkerLockModel,
            nowFn,
            lockLeaseMs
        );
        if (!stillLocked) {
            lockState.lost = true;
            console.warn("[EscalationWorker] Lost distributed lock during sent-attempt reconciliation; stopping safely.");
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

            const rule = escalation.ruleId
                ? await execLean(EscalationRuleModel.findById(escalation.ruleId))
                : null;
            const targetLevel =
                rule && Array.isArray(rule.escalationLevels)
                    ? getNextEscalationLevel({
                        escalationLevels: rule.escalationLevels,
                        currentLevel: escalation.currentLevel,
                    })
                    : null;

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

const formatIndexKeys = (keys) =>
    `{ ${keys.map(([field, dir]) => `${field}: ${dir}`).join(", ")} }`;

const hasExactIndex = (
    indexes,
    expectedKeys,
    requireUnique = true,
    expireAfterSeconds = undefined
) => {
    if (!Array.isArray(indexes)) {
        return false;
    }
    return indexes.some((indexSpec) => {
        if (
            (requireUnique && indexSpec?.unique !== true) ||
            (expireAfterSeconds !== undefined &&
                indexSpec?.expireAfterSeconds !== expireAfterSeconds) ||
            !indexSpec?.key ||
            typeof indexSpec.key !== "object"
        ) {
            return false;
        }
        const keyEntries = Object.entries(indexSpec.key);
        if (keyEntries.length !== expectedKeys.length) {
            return false;
        }
        return expectedKeys.every(
            ([field, dir], idx) => keyEntries[idx][0] === field && keyEntries[idx][1] === dir
        );
    });
};

const hasExactUniqueIndex = (indexes, expectedKeys) => hasExactIndex(indexes, expectedKeys, true);

const isAutoIndexDisabled = (Model, mongooseInstance = mongoose) =>
    Model?.schema?.options?.autoIndex === false ||
    Model?.db?.config?.autoIndex === false ||
    mongooseInstance?.connection?.config?.autoIndex === false ||
    mongooseInstance?.get?.("autoIndex") === false;

const readCollectionIndexes = async (Model) => {
    if (!Model?.collection || typeof Model.collection.indexes !== "function") {
        throw new Error(
            `[EscalationWorker] Collection index inspection is unavailable for ${Model?.modelName || "model"}.`
        );
    }
    try {
        return await Model.collection.indexes();
    } catch (error) {
        if (error?.code === 26 || error?.codeName === "NamespaceNotFound") {
            return [];
        }
        throw error;
    }
};

export const ensureEscalationWorkerIndexes = async (customDeps = {}) => {
    const deps = resolveWorkerDeps(customDeps);
    const mongooseInstance = customDeps.mongooseInstance || mongoose;
    const usingCustomModels = Boolean(
        customDeps.EscalationAttemptModel ||
        customDeps.WorkerLockModel ||
        customDeps.IssueEscalationModel ||
        customDeps.EscalationRuleModel
    );

    if (!usingCustomModels && mongooseInstance.connection.readyState !== 1) {
        throw new Error(
            "[EscalationWorker] Cannot initialize or verify MongoDB indexes before database connection is ready."
        );
    }

    const verifiedIndexes = {};
    const createdModels = new Set();

    for (const spec of REQUIRED_WORKER_INDEXES) {
        const Model = deps[spec.modelKey];
        if (!Model) {
            throw new Error(`[EscalationWorker] Missing required model: ${spec.label}`);
        }

        const indexLabel = spec.unique
            ? "unique index"
            : spec.expireAfterSeconds !== undefined
                ? "TTL index"
                : "index";
        let indexes = verifiedIndexes[spec.label] || (await readCollectionIndexes(Model));
        let verified = hasExactIndex(
            indexes,
            spec.keys,
            spec.unique,
            spec.expireAfterSeconds
        );

        if (!verified) {
            if (isAutoIndexDisabled(Model, mongooseInstance)) {
                throw new Error(
                    `[EscalationWorker] Required ${indexLabel} ${formatIndexKeys(spec.keys)} on ${spec.label} is missing and autoIndex is disabled. Build indexes before starting the worker.`
                );
            }

            if (!createdModels.has(spec.modelKey)) {
                if (typeof Model.createIndexes !== "function") {
                    throw new Error(
                        `[EscalationWorker] Cannot create required ${indexLabel} ${formatIndexKeys(spec.keys)} on ${spec.label}: createIndexes() is unavailable.`
                    );
                }

                await Model.createIndexes();
                createdModels.add(spec.modelKey);
                indexes = await readCollectionIndexes(Model);
            }

            verified = hasExactIndex(
                indexes,
                spec.keys,
                spec.unique,
                spec.expireAfterSeconds
            );
        }

        if (!verified) {
            throw new Error(
                `[EscalationWorker] Required ${indexLabel} ${formatIndexKeys(spec.keys)} on ${spec.label} could not be verified via collection.indexes().`
            );
        }

        verifiedIndexes[spec.label] = indexes;
    }

    if (!usingCustomModels) {
        realIndexesVerified = true;
    }

    return { verified: true, indexes: verifiedIndexes };
};

const markOverdueEscalations = async (
    deps,
    cycleNow,
    lockState = { lost: false },
    { pageSize = DEFAULT_PAGE_SIZE, maxRecords = DEFAULT_MAX_RECORDS_PER_CYCLE } = {}
) => {
    const {
        IssueModel,
        IssueEscalationModel,
        WorkerLockModel,
        nowFn,
        lockLeaseMs,
        shouldStopFn,
        ownerId,
    } = deps;

    let overdueMarked = 0;
    let scanned = 0;
    let cursor = null;

    while (scanned < maxRecords && !shouldStopFn() && !lockState.lost) {
        const limit = Math.min(pageSize, maxRecords - scanned);
        const dueFilter = cursor
            ? {
                $or: [
                    { dueAt: { $gt: cursor.dueAt, $lte: cycleNow } },
                    { dueAt: cursor.dueAt, _id: { $gt: cursor._id } },
                ],
            }
            : { dueAt: { $ne: null, $lte: cycleNow } };

        const page = await execLean(
            IssueEscalationModel.find({
                escalationStatus: "active",
                ...dueFilter,
            })
                .sort({ dueAt: 1, _id: 1 })
                .limit(limit)
        );

        if (!page || page.length === 0) {
            break;
        }

        const stillLocked = await renewWorkerLock(
            ownerId,
            WorkerLockModel,
            nowFn,
            lockLeaseMs
        );
        if (!stillLocked) {
            lockState.lost = true;
            console.warn(
                "[EscalationWorker] Lost distributed lock during overdue sweep; stopping safely."
            );
            break;
        }

        scanned += page.length;
        const issueIds = [...new Set(page.map((item) => item.issueId).filter(Boolean))];
        const issues =
            issueIds.length > 0
                ? await execLean(
                    IssueModel.find({ _id: { $in: issueIds } }).select("_id status")
                )
                : [];
        const issueById = new Map((issues || []).map((doc) => [String(doc._id), doc]));

        const idsToMarkOverdue = [];

        for (const escalation of page) {
            const issue = issueById.get(String(escalation.issueId));
            if (!issue) {
                await cancelOrphanedEscalation(escalation._id, IssueEscalationModel);
                continue;
            }
            if (issue.status === "Resolved") {
                await reconcileResolvedEscalation(
                    escalation._id,
                    cycleNow,
                    IssueEscalationModel
                );
                continue;
            }
            idsToMarkOverdue.push(escalation._id);
        }

        if (idsToMarkOverdue.length > 0 && typeof IssueEscalationModel.updateMany === "function") {
            const res = await IssueEscalationModel.updateMany(
                {
                    _id: { $in: idsToMarkOverdue },
                    escalationStatus: "active",
                    dueAt: { $ne: null, $lte: cycleNow },
                },
                { $set: { escalationStatus: "overdue" } }
            );
            overdueMarked += res?.modifiedCount ?? idsToMarkOverdue.length;
        } else if (idsToMarkOverdue.length > 0) {
            for (const escId of idsToMarkOverdue) {
                const updated = await IssueEscalationModel.findOneAndUpdate(
                    {
                        _id: escId,
                        escalationStatus: "active",
                        dueAt: { $ne: null, $lte: cycleNow },
                    },
                    { $set: { escalationStatus: "overdue" } }
                );
                if (updated) {
                    overdueMarked += 1;
                }
            }
        }

        const lastItem = page[page.length - 1];
        cursor = { _id: lastItem._id, dueAt: lastItem.dueAt };

        if (page.length < limit) {
            break;
        }
    }

    return overdueMarked;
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
        lockLeaseMs,
        heartbeatIntervalMs,
        shouldStopFn,
    } = deps;
    const skipDbReadyCheck = Boolean(customDeps.IssueEscalationModel);

    if (isWorkerDisabled()) {
        return { skipped: "disabled" };
    }
    if (shouldStopFn()) {
        return { skipped: "shutting_down" };
    }
    if (!skipDbReadyCheck && mongoose.connection.readyState !== 1) {
        return { skipped: "db_not_connected" };
    }
    if (!skipDbReadyCheck && !realIndexesVerified) {
        await ensureEscalationWorkerIndexes(customDeps);
    }
    if (shouldStopFn()) {
        return { skipped: "shutting_down" };
    }
    if (!skipDbReadyCheck && isCycleRunningLocally) {
        return { skipped: "local_overlap" };
    }

    if (!skipDbReadyCheck) {
        isCycleRunningLocally = true;
    }
    const ownerId = deps.ownerId || createOwnerId();
    const lockState = { lost: false };
    const depsWithOwner = {
        ...deps,
        ownerId,
        isLockLostFn: () => lockState.lost || Boolean(deps.isLockLostFn?.()),
    };

    const executeCycle = async () => {
        let lockAcquired = false;
        let lockHeartbeat = null;

        try {
            lockAcquired = await acquireWorkerLock(
                ownerId,
                WorkerLockModel,
                nowFn,
                lockLeaseMs
            );
            if (!lockAcquired) {
                return { skipped: "distributed_lock_held" };
            }

            lockHeartbeat = startLeaseHeartbeat({
                intervalMs: heartbeatIntervalMs,
                onTick: () => renewWorkerLock(ownerId, WorkerLockModel, nowFn, lockLeaseMs),
                onLost: () => {
                    lockState.lost = true;
                    console.warn(
                        `[EscalationWorker] Heartbeat detected distributed lock loss for owner ${ownerId}.`
                    );
                },
            });

            await reconcilePendingSentAttempts(depsWithOwner, lockState);

            const cycleNow = nowFn();
            const summary = {
                checked: 0,
                escalated: 0,
                exhausted: 0,
                failed: 0,
                overdueMarked: 0,
            };
            summary.overdueMarked = await markOverdueEscalations(depsWithOwner, cycleNow, lockState, {
                pageSize,
                maxRecords,
            });
            let cursor = null;

            while (summary.checked < maxRecords && !shouldStopFn() && !lockState.lost) {
                const limit = Math.min(pageSize, maxRecords - summary.checked);
                const dueFilter = cursor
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
                    : { nextEscalationAt: { $ne: null, $lte: cycleNow } };

                const query = {
                    escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                    manualReconciliationRequired: { $ne: true },
                    $and: [
                        dueFilter,
                        {
                            $or: [
                                { nextRetryAt: null },
                                { nextRetryAt: { $lte: cycleNow } },
                            ],
                        },
                    ],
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
                    if (shouldStopFn()) {
                        console.info("[EscalationWorker] Shutdown requested; stopping cycle cleanly.");
                        return summary;
                    }
                    if (lockState.lost) {
                        return summary;
                    }

                    const stillLocked = await renewWorkerLock(
                        ownerId,
                        WorkerLockModel,
                        nowFn,
                        lockLeaseMs
                    );
                    if (!stillLocked) {
                        lockState.lost = true;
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
            lockHeartbeat?.stop();
            if (lockAcquired) {
                await releaseWorkerLock(ownerId, WorkerLockModel, {
                    lockLost: lockState.lost,
                });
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

export const startAutomaticEscalationWorker = async ({
    intervalMs = DEFAULT_INTERVAL_MS,
    runOnStart = false,
    shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS,
    ...customDeps
} = {}) => {
    if (isWorkerDisabled()) {
        console.info("[EscalationWorker] Automatic escalation worker disabled via ESCALATION_WORKER_ENABLED=false.");
        return { stop: async () => {} };
    }

    const controller = {
        stopped: false,
        timer: null,
        activeCycle: null,
        stopPromise: null,
    };

    await ensureEscalationWorkerIndexes(customDeps);

    const stop = ({ graceMs = shutdownGraceMs } = {}) => {
        if (controller.stopPromise) {
            return controller.stopPromise;
        }
        controller.stopped = true;
        if (controller.timer) {
            clearInterval(controller.timer);
            controller.timer = null;
        }
        controller.stopPromise = (async () => {
            const waitForCycles = Promise.all([
                controller.activeCycle ? controller.activeCycle.catch(() => {}) : Promise.resolve(),
                activeCyclePromise ? activeCyclePromise.catch(() => {}) : Promise.resolve(),
            ]);

            if (Number.isFinite(graceMs) && graceMs > 0) {
                let graceTimer;
                const finishedInGrace = await Promise.race([
                    waitForCycles.then(() => true),
                    new Promise((resolve) => {
                        graceTimer = setTimeout(() => resolve(false), graceMs);
                        graceTimer.unref?.();
                    }),
                ]);
                if (graceTimer) {
                    clearTimeout(graceTimer);
                }
                if (!finishedInGrace) {
                    console.warn(
                        `[EscalationWorker] Shutdown grace period (${graceMs}ms) elapsed while an escalation cycle remained in flight; leaving any ambiguous sending attempt for safe delivery_unknown recovery.`
                    );
                    return { timedOut: true };
                }
            } else {
                await waitForCycles;
            }
            console.info("[EscalationWorker] Stopped gracefully.");
            return { timedOut: false };
        })();
        return controller.stopPromise;
    };

    const triggerCycle = () => {
        if (controller.stopped) {
            return Promise.resolve({ skipped: "shutting_down" });
        }
        if (controller.activeCycle) {
            return Promise.resolve({ skipped: "local_overlap" });
        }
        const cyclePromise = runAutomaticEscalationCycle({
            ...customDeps,
            shouldStopFn: () =>
                controller.stopped || Boolean(customDeps.shouldStopFn?.()),
        }).finally(() => {
            if (controller.activeCycle === cyclePromise) {
                controller.activeCycle = null;
            }
        });
        controller.activeCycle = cyclePromise;
        return cyclePromise;
    };

    if (controller.stopped) {
        return { stop };
    }

    console.info(
        `[EscalationWorker] Verified required MongoDB indexes and started with ${intervalMs}ms check interval.`
    );

    if (runOnStart) {
        void triggerCycle();
    }

    controller.timer = setInterval(() => {
        void triggerCycle();
    }, intervalMs);

    return { stop };
};
