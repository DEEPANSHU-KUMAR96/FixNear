
import EscalationRule from "../models/escalation-rule.model.js";
import IssueEscalation from "../models/issue-escalation.model.js";

const ACTIVE_ESCALATION_STATUSES = ["active", "overdue", "escalated"];

const addHours = (date, hours) =>
    new Date(date.getTime() + hours * 60 * 60 * 1000);

const execLean = (queryOrValue) =>
    queryOrValue && typeof queryOrValue.lean === "function"
        ? queryOrValue.lean()
        : queryOrValue;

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
    { IssueEscalationModel = IssueEscalation } = {}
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
                nextEscalationAt: null,
                nextRetryAt: null,
                manualReconciliationRequired: false,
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
        IssueEscalationModel = IssueEscalation,
        EscalationRuleModel = EscalationRule,
        now = new Date(),
    } = {}
) => {
    if (!issue?._id) return null;

    if (issue.status === "Resolved") {
        return resolveIssueEscalation(issue._id, { IssueEscalationModel, now });
    }

    if (!categoryChanged && !priorityChanged) {
        return null;
    }

    const existing = await execLean(
        IssueEscalationModel.findOne({ issueId: issue._id })
    );

    if (existing && !ACTIVE_ESCALATION_STATUSES.includes(existing.escalationStatus)) {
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
                escalationStatus: dueAt <= now ? "overdue" : "active",
                nextRetryAt: null,
                manualReconciliationRequired: false,
            });
        } catch (error) {
            if (error?.code === 11000) {
                return null;
            }
            throw error;
        }
    }

    if (!matchingRule) {
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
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
    }

    const dueAt = calculateSlaDeadline({
        createdAt: issue.createdAt || now,
        slaHours: matchingRule.slaHours,
    });
    const nextEscalationAt = calculateNextEscalationAt({
        createdAt: issue.createdAt || now,
        escalationLevels: matchingRule.escalationLevels,
        currentLevel: existing.currentLevel,
    });

    if (existing.currentLevel > 0 && !nextEscalationAt) {
        return IssueEscalationModel.findOneAndUpdate(
            {
                _id: existing._id,
                escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
                currentLevel: existing.currentLevel,
            },
            {
                $set: {
                    ruleId: matchingRule._id,
                    dueAt,
                    escalationStatus: "exhausted",
                    nextEscalationAt: null,
                    nextRetryAt: null,
                    manualReconciliationRequired: false,
                },
            },
            { returnDocument: "after", runValidators: true }
        );
    }

    if (nextEscalationAt && nextEscalationAt < dueAt) {
        throw new Error("Escalation deadline cannot be earlier than the SLA deadline");
    }

    const nextStatus =
        existing.currentLevel > 0
            ? existing.escalationStatus
            : dueAt <= now
                ? "overdue"
                : "active";

    return IssueEscalationModel.findOneAndUpdate(
        {
            _id: existing._id,
            escalationStatus: { $in: ACTIVE_ESCALATION_STATUSES },
            currentLevel: existing.currentLevel,
        },
        {
            $set: {
                ruleId: matchingRule._id,
                dueAt,
                nextEscalationAt,
                escalationStatus: nextStatus,
                ...(existing.manualReconciliationRequired !== true && {
                    nextRetryAt: null,
                }),
            },
        },
        { returnDocument: "after", runValidators: true }
    );
};
