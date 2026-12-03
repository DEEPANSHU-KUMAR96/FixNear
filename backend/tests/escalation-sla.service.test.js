import test from "node:test";
import assert from "node:assert/strict";
import {
    buildInitialSlaSchedule,
    calculateNextEscalationAt,
    calculateSlaDeadline,
    getNextEscalationLevel,
} from "../src/services/escalation-sla.service.js";

test("getNextEscalationLevel picks lowest level strictly greater than currentLevel", () => {
    const levels = [
        { level: 3, afterHours: 72, targetOfficeTypes: ["MP"] },
        { level: 1, afterHours: 24, targetOfficeTypes: ["Ward Councillor"] },
        { level: 2, afterHours: 48, targetOfficeTypes: ["MLA"] },
    ];

    assert.equal(getNextEscalationLevel({ escalationLevels: levels, currentLevel: 0 }).level, 1);
    assert.equal(getNextEscalationLevel({ escalationLevels: levels, currentLevel: 1 }).level, 2);
    assert.equal(getNextEscalationLevel({ escalationLevels: levels, currentLevel: 2 }).level, 3);
    assert.equal(getNextEscalationLevel({ escalationLevels: levels, currentLevel: 3 }), null);
});

test("calculateNextEscalationAt uses rule levels and returns null when exhausted", () => {
    const createdAt = "2026-12-01T00:00:00.000Z";
    const levels = [
        { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
        { level: 2, afterHours: 36, targetOfficeTypes: ["Municipal Officer"] },
    ];

    const firstDeadline = calculateNextEscalationAt({
        createdAt,
        escalationLevels: levels,
        currentLevel: 0,
    });
    assert.equal(firstDeadline.toISOString(), "2026-12-01T12:00:00.000Z");

    const secondDeadline = calculateNextEscalationAt({
        createdAt,
        escalationLevels: levels,
        currentLevel: 1,
    });
    assert.equal(secondDeadline.toISOString(), "2026-12-02T12:00:00.000Z");

    const exhausted = calculateNextEscalationAt({
        createdAt,
        escalationLevels: levels,
        currentLevel: 2,
    });
    assert.equal(exhausted, null);
});

test("calculateSlaDeadline and buildInitialSlaSchedule enforce matching active rule invariants", () => {
    const issue = {
        category: "Road",
        priority: "High",
        createdAt: "2026-12-01T00:00:00.000Z",
    };
    const rule = {
        category: "Road",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [{ level: 1, afterHours: 24, targetOfficeTypes: ["Ward Councillor"] }],
    };

    assert.equal(
        calculateSlaDeadline({ createdAt: issue.createdAt, slaHours: 12 }).toISOString(),
        "2026-12-01T12:00:00.000Z"
    );

    const schedule = buildInitialSlaSchedule({ issue, rule });
    assert.equal(schedule.dueAt.toISOString(), "2026-12-01T12:00:00.000Z");
    assert.equal(schedule.nextEscalationAt.toISOString(), "2026-12-02T00:00:00.000Z");
});
