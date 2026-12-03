
const addHours = (date, hours) =>
    new Date(date.getTime() + hours * 60 * 60 * 1000);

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
