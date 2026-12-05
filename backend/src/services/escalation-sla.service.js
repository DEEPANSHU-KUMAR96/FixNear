
import mongoose from "mongoose";
import EscalationAttempt from "../models/escalation-attempt.model.js";
import EscalationRule from "../models/escalation-rule.model.js";
import IssueEscalation from "../models/issue-escalation.model.js";

const ACTIVE_ESCALATION_STATUSES = ["active", "overdue", "escalated"];

const addHours = (date, hours) =>
    new Date(date.getTime() + hours * 60 * 60 * 1000);

const execLean = (queryOrValue) =>
    queryOrValue && typeof queryOrValue.lean === "function"
        ? queryOrValue.lean()
        : queryOrValue;

const getEscalationEpoch = (doc) =>
    Number.isInteger(doc?.escalationEpoch) && doc.escalationEpoch >= 1
        ? doc.escalationEpoch
        : 1;

const resolveAttemptModel = (customModel) => {
    if (customModel) {
        return customModel;
    }
    return mongoose.connection.readyState === 1 ? EscalationAttempt : null;
};

const hasUnresolvedAmbiguousAttempt = async (
    escalationId,
    customAttemptModel = null
) => {
    const attemptModel = resolveAttemptModel(customAttemptModel);
    if (!escalationId || typeof attemptModel?.findOne !== "function") {
        return false;
    }
    const existing = await execLean(
        attemptModel.findOne({
            escalationId,
            status: { $in: ["delivery_unknown", "sending"] },
        })
    );
    return Boolean(existing);
};

const clearOldFailedAttemptRetryDelays = async (
    escalationId,
    { EscalationAttemptModel = null, excludeRuleId = null } = {}
) => {
    const attemptModel = resolveAttemptModel(EscalationAttemptModel);
    if (!escalationId || typeof attemptModel?.updateMany !== "function") {
        return;
    }
    const filter = {
        escalationId,
        status: "failed",
        ...(excludeRuleId && { ruleId: { $ne: excludeRuleId } }),
    };
    await attemptModel.updateMany(filter, {
        $set: { nextRetryAt: null },
    });
};

/**
 * Calculate complaint resolution deadline.
 * SLA hours are counted from complaint creation time.
 */
export const calculateSlaDeadline = ({ createdAt, slaHours }) => {
    const startDate = new Date(createdAt);

    if (Number.isNaN(startDate.getTime())) {
        throw new Error("Invalid complaint creation date");
    }

    if (!Number.isFinite(slaHours) || slaHours < 1) {
        throw new Error("SLA hours must be at least 1");
    }

    return addHours(startDate, slaHours);
};

/**
 * Determine the next eligible escalation level greater than currentLevel.
 */
export const getNextEscalationLevel = ({
    escalationLevels = [],
    currentLevel = 0,
}) => {
    if (!Array.isArray(escalationLevels)) {
        throw new Error("Escalation levels must be an array");
    }

    if (!Number.isInteger(currentLevel) || currentLevel < 0) {
        throw new Error("Invalid current escalation level");
    }

    const nextLevel = escalationLevels
        .filter((item) => Number.isInteger(item?.level) && item.level > currentLevel)
        .sort((a, b) => a.level - b.level)[0];

    if (!nextLevel) {
        return null;
    }

    if (
        !Number.isFinite(nextLevel.afterHours) ||
        nextLevel.afterHours < 1
    ) {
        throw new Error("Invalid escalation deadline");
    }

    return nextLevel;
};

/**
 * Find the next escalation deadline.
 *
 * afterHours means total elapsed hours since
 * the complaint was originally created.
 */
export const calculateNextEscalationAt = ({
    createdAt,
    escalationLevels = [],
    currentLevel = 0,
}) => {
    const startDate = new Date(createdAt);

    if (Number.isNaN(startDate.getTime())) {
        throw new Error("Invalid complaint creation date");
    }

    const nextLevel = getNextEscalationLevel({
        escalationLevels,
        currentLevel,
    });

    if (!nextLevel) {
        return null;
    }

    return addHours(startDate, nextLevel.afterHours);
};

/**
 * Prepare initial SLA tracking dates for a complaint.
 */
export const buildInitialSlaSchedule = ({ issue, rule }) => {
    if (!issue || !rule) {
        throw new Error("Issue and escalation rule are required");
    }

    if (issue.category !== rule.category) {
        throw new Error("Escalation rule category mismatch");
    }

    if (issue.priority !== rule.priority) {
        throw new Error("Escalation rule priority mismatch");
    }

    if (rule.isActive !== true) {
        throw new Error("Escalation rule is inactive");
    }

    const dueAt = calculateSlaDeadline({
        createdAt: issue.createdAt,
        slaHours: rule.slaHours,
    });

    const nextEscalationAt = calculateNextEscalationAt({
        createdAt: issue.createdAt,
        escalationLevels: rule.escalationLevels,
        currentLevel: 0,
    });

    if (nextEscalationAt && nextEscalationAt < dueAt) {
        throw new Error(
            "Escalation deadline cannot be earlier than the SLA deadline"
        );
    }

    return {
        dueAt,
        nextEscalationAt,
    };
};

/**
 * Synchronize IssueEscalation to resolved without modifying cancelled/exhausted/already-resolved records.
 */
export const resolveIssueEscalation = async (
    issueId,
    { IssueEscalationModel = IssueEscalation, now = new Date() } = {}
) => {
    if (!issueId) return null;
    return IssueEscalationModel.findOneAndUpdate(
        {
            issueId,
            escalationStatus: { $nin: ["cancelled", "exhausted", "resolved"] },
        },
        {
            $set: {
                escalationStatus: "resolved",
                statusReason: "issue_resolved",
                nextEscalationAt: null,
                nextRetryAt: null,
                manualReconciliationRequired: false,
                resolvedAt: now,
            },
        },
        { returnDocument: "after", runValidators: true }
    );
};

/**
 * Cancel an active/overdue/escalated tracking record cleanly without touching terminal states.
 */
export const cancelIssueEscalation = async (
    issueId,
    { IssueEscalationModel = IssueEscalation, statusReason = "issue_deleted" } = {}
) => {
    if (!issueId) return null;
    return IssueEscalationModel.findOneAndUpdate(
        {
            issueId,
            escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
        },
        {
            $set: {
                escalationStatus: "cancelled",
                statusReason,
                nextEscalationAt: null,
                nextRetryAt: null,
                manualReconciliationRequired: false,
            },
        },
        { returnDocument: "after", runValidators: true }
    );
};

/**
 * Safely reactivate IssueEscalation when a Resolved complaint is reopened (or a missing-rule cancellation is recovered).
 * Preserves currentLevel and history, increments escalationEpoch to fence stale pre-resolve attempts,
 * shifts scheduleAnchorAt by paused duration to prevent post-reopen notification bursts,
 * and preserves delivery_unknown / sending manual reconciliation holds.
 */
export const reactivateIssueEscalation = async (
    issue,
    {
        IssueEscalationModel = IssueEscalation,
        EscalationRuleModel = EscalationRule,
        EscalationAttemptModel = null,
        previousStatus = "Resolved",
        now = new Date(),
    } = {}
) => {
    if (!issue?._id || issue.status === "Resolved") {
        return null;
    }

    const existing = await execLean(
        IssueEscalationModel.findOne({ issueId: issue._id })
    );

    const matchingRule = await execLean(
        EscalationRuleModel.findOne({
            category: issue.category,
            priority: issue.priority,
            isActive: true,
        })
    );

    if (!existing) {
        if (!matchingRule) {
            console.warn(
                `[EscalationSLA] Reopened issue ${issue._id} has no existing escalation and no active rule for (${issue.category}, ${issue.priority}); leaving unscheduled.`
            );
            return null;
        }
        const { dueAt, nextEscalationAt } = buildInitialSlaSchedule({
            issue: { ...issue, createdAt: now },
            rule: matchingRule,
        });
        try {
            return await IssueEscalationModel.create({
                issueId: issue._id,
                ruleId: matchingRule._id,
                dueAt,
                nextEscalationAt,
                scheduleAnchorAt: now,
                escalationEpoch: 1,
                escalationStatus: dueAt <= now ? "overdue" : "active",
                nextRetryAt: null,
                manualReconciliationRequired: false,
                statusReason: null,
            });
        } catch (error) {
            if (error?.code === 11000) {
                return null;
            }
            throw error;
        }
    }

    if (existing.escalationStatus === "exhausted") {
        return existing;
    }

    if (
        existing.escalationStatus === "cancelled" &&
        existing.statusReason !== "no_matching_active_rule"
    ) {
        return existing;
    }

    if (ACTIVE_ESCALATION_STATUSES.includes(existing.escalationStatus)) {
        return syncIssueEscalationOnMutation(issue, {
            categoryChanged: String(existing.ruleId) !== String(matchingRule?._id),
            IssueEscalationModel,
            EscalationRuleModel,
            EscalationAttemptModel,
            now,
        });
    }

    const nextEpoch = getEscalationEpoch(existing) + 1;
    const currentLevel = existing.currentLevel || 0;
    const hasAmbiguousAttempt = await hasUnresolvedAmbiguousAttempt(
        existing._id,
        EscalationAttemptModel
    );

    if (!matchingRule) {
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
                escalationStatus: existing.escalationStatus,
                currentLevel,
            },
            {
                $set: {
                    escalationStatus: "cancelled",
                    statusReason: "no_matching_active_rule",
                    resolvedAt: null,
                    nextEscalationAt: null,
                    nextRetryAt: null,
                    escalationEpoch: nextEpoch,
                    manualReconciliationRequired: hasAmbiguousAttempt,
                },
                $push: {
                    history: {
                        level: currentLevel,
                        escalatedAt: now,
                        reason: `Complaint reopened from ${previousStatus} without matching active rule; escalation cancelled cleanly`,
                        notificationStatus: "pending",
                    },
                },
            },
            { returnDocument: "after", runValidators: true }
        );
    }

    const nextLevel = getNextEscalationLevel({
        escalationLevels: matchingRule.escalationLevels,
        currentLevel,
    });

    if (currentLevel > 0 && !nextLevel) {
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
                escalationStatus: existing.escalationStatus,
                currentLevel,
            },
            {
                $set: {
                    ruleId: matchingRule._id,
                    escalationStatus: "exhausted",
                    statusReason: null,
                    resolvedAt: null,
                    nextEscalationAt: null,
                    nextRetryAt: null,
                    escalationEpoch: nextEpoch,
                    manualReconciliationRequired: hasAmbiguousAttempt,
                },
                $push: {
                    history: {
                        level: currentLevel,
                        escalatedAt: now,
                        reason: `Complaint reopened from ${previousStatus} at final configured level; marked exhausted`,
                        notificationStatus: "pending",
                    },
                },
            },
            { returnDocument: "after", runValidators: true }
        );
    }

    const prevAnchor = new Date(existing.scheduleAnchorAt || issue.createdAt || now);
    const pausedSince = existing.resolvedAt
        ? new Date(existing.resolvedAt)
        : prevAnchor;
    const rawElapsedMs =
        Number.isNaN(prevAnchor.getTime()) || Number.isNaN(pausedSince.getTime())
            ? 0
            : Math.max(0, pausedSince.getTime() - prevAnchor.getTime());

    // Cap pre-resolution elapsed time at the next pending threshold so a long resolved gap
    // never compresses multiple remaining escalation levels into an immediate burst.
    const capHours = nextLevel ? nextLevel.afterHours : matchingRule.slaHours;
    const clampedElapsedMs = Math.min(rawElapsedMs, capHours * 60 * 60 * 1000);
    const newAnchor = new Date(now.getTime() - clampedElapsedMs);

    const dueAt = calculateSlaDeadline({
        createdAt: newAnchor,
        slaHours: matchingRule.slaHours,
    });
    const nextEscalationAt = calculateNextEscalationAt({
        createdAt: newAnchor,
        escalationLevels: matchingRule.escalationLevels,
        currentLevel,
    });

    if (nextEscalationAt && nextEscalationAt < dueAt) {
        throw new Error("Escalation deadline cannot be earlier than the SLA deadline");
    }

    const nextStatus =
        currentLevel > 0
            ? "escalated"
            : dueAt <= now
                ? "overdue"
                : "active";

    await clearOldFailedAttemptRetryDelays(existing._id, {
        EscalationAttemptModel,
    });

    return IssueEscalationModel.findOneAndUpdate(
        {
            _id: existing._id,
            escalationStatus: existing.escalationStatus,
            currentLevel,
        },
        {
            $set: {
                ruleId: matchingRule._id,
                dueAt,
                nextEscalationAt,
                scheduleAnchorAt: newAnchor,
                escalationStatus: nextStatus,
                statusReason: null,
                resolvedAt: null,
                nextRetryAt: null,
                escalationEpoch: nextEpoch,
                manualReconciliationRequired: hasAmbiguousAttempt,
            },
            $push: {
                history: {
                    level: currentLevel,
                    escalatedAt: now,
                    reason: `Complaint reopened from ${previousStatus}; SLA escalation reactivated (epoch ${nextEpoch})`,
                    notificationStatus: "pending",
                },
            },
        },
        { returnDocument: "after", runValidators: true }
    );
};

/**
 * Synchronize IssueEscalation when an issue's status, category, or priority changes.
 */
export const syncIssueEscalationOnMutation = async (
    issue,
    {
        categoryChanged = false,
        priorityChanged = false,
        previousStatus = null,
        forceRuleSync = false,
        IssueEscalationModel = IssueEscalation,
        EscalationRuleModel = EscalationRule,
        EscalationAttemptModel = null,
        now = new Date(),
    } = {}
) => {
    if (!issue?._id) return null;

    if (issue.status === "Resolved") {
        return resolveIssueEscalation(issue._id, { IssueEscalationModel, now });
    }

    if (previousStatus === "Resolved" && issue.status !== "Resolved") {
        return reactivateIssueEscalation(issue, {
            IssueEscalationModel,
            EscalationRuleModel,
            EscalationAttemptModel,
            previousStatus,
            now,
        });
    }

    if (!categoryChanged && !priorityChanged && !forceRuleSync) {
        return null;
    }

    const existing = await execLean(
        IssueEscalationModel.findOne({ issueId: issue._id })
    );

    const isRecoverableRuleCancel =
        existing?.escalationStatus === "cancelled" &&
        existing?.statusReason === "no_matching_active_rule";

    if (
        existing &&
        !ACTIVE_ESCALATION_STATUSES.includes(existing.escalationStatus) &&
        !isRecoverableRuleCancel
    ) {
        return existing;
    }

    const matchingRule = await execLean(
        EscalationRuleModel.findOne({
            category: issue.category,
            priority: issue.priority,
            isActive: true,
        })
    );

    if (!existing) {
        if (!matchingRule) {
            return null;
        }
        const { dueAt, nextEscalationAt } = buildInitialSlaSchedule({
            issue,
            rule: matchingRule,
        });
        try {
            return await IssueEscalationModel.create({
                issueId: issue._id,
                ruleId: matchingRule._id,
                dueAt,
                nextEscalationAt,
                scheduleAnchorAt: issue.createdAt || now,
                escalationEpoch: 1,
                escalationStatus: dueAt <= now ? "overdue" : "active",
                nextRetryAt: null,
                manualReconciliationRequired: false,
                statusReason: null,
            });
        } catch (error) {
            if (error?.code === 11000) {
                return null;
            }
            throw error;
        }
    }

    const hasAmbiguousAttempt = await hasUnresolvedAmbiguousAttempt(
        existing._id,
        EscalationAttemptModel
    );

    if (!matchingRule) {
        if (isRecoverableRuleCancel) {
            return existing;
        }
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
            },
            {
                $set: {
                    escalationStatus: "cancelled",
                    statusReason: "no_matching_active_rule",
                    nextEscalationAt: null,
                    nextRetryAt: null,
                    manualReconciliationRequired: hasAmbiguousAttempt,
                },
            },
            { returnDocument: "after", runValidators: true }
        );
    }

    const anchorDate = existing.scheduleAnchorAt || issue.createdAt || now;
    const dueAt = calculateSlaDeadline({
        createdAt: anchorDate,
        slaHours: matchingRule.slaHours,
    });
    const nextEscalationAt = calculateNextEscalationAt({
        createdAt: anchorDate,
        escalationLevels: matchingRule.escalationLevels,
        currentLevel: existing.currentLevel,
    });

    const currentLevel = existing.currentLevel || 0;

    if (currentLevel > 0 && !nextEscalationAt) {
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
                escalationStatus: existing.escalationStatus,
                currentLevel,
            },
            {
                $set: {
                    ruleId: matchingRule._id,
                    dueAt,
                    escalationStatus: "exhausted",
                    statusReason: null,
                    nextEscalationAt: null,
                    nextRetryAt: null,
                    manualReconciliationRequired: hasAmbiguousAttempt,
                },
            },
            { returnDocument: "after", runValidators: true }
        );
    }

    if (nextEscalationAt && nextEscalationAt < dueAt) {
        throw new Error("Escalation deadline cannot be earlier than the SLA deadline");
    }

    const ruleChanged = String(existing.ruleId) !== String(matchingRule._id);
    if (ruleChanged || isRecoverableRuleCancel) {
        await clearOldFailedAttemptRetryDelays(existing._id, {
            EscalationAttemptModel,
            excludeRuleId: matchingRule._id,
        });
    }

    const preserveManualPause =
        hasAmbiguousAttempt || existing.manualReconciliationRequired === true;

    const nextStatus =
        currentLevel > 0
            ? "escalated"
            : dueAt <= now
                ? "overdue"
                : "active";

    return IssueEscalationModel.findOneAndUpdate(
        {
            _id: existing._id,
            escalationStatus: existing.escalationStatus,
            currentLevel,
        },
        {
            $set: {
                ruleId: matchingRule._id,
                dueAt,
                nextEscalationAt,
                escalationStatus: nextStatus,
                statusReason: null,
                ...(isRecoverableRuleCancel && {
                    escalationEpoch: getEscalationEpoch(existing) + 1,
                }),
                ...(preserveManualPause
                    ? { manualReconciliationRequired: true }
                    : { nextRetryAt: null, manualReconciliationRequired: false }),
            },
            ...(isRecoverableRuleCancel && {
                $push: {
                    history: {
                        level: currentLevel,
                        escalatedAt: now,
                        reason: "Matching active escalation rule restored after category/priority update; escalation reactivated",
                        notificationStatus: "pending",
                    },
                },
            }),
        },
        { returnDocument: "after", runValidators: true }
    );
};
