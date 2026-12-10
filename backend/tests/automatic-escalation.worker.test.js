import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
    ensureEscalationWorkerIndexes,
    processEscalationRecord,
    reconcileSentAttempt,
    runAutomaticEscalationCycle,
    startAutomaticEscalationWorker,
} from "../src/workers/automatic-escalation.worker.js";
import {
    cancelIssueEscalation,
    reactivateIssueEscalation,
    resolveIssueEscalation,
    syncIssueEscalationOnMutation,
} from "../src/services/escalation-sla.service.js";
import { sendEmail } from "../src/services/email.service.js";
import { createShutdownHandler, startServer } from "../src/server-lifecycle.js";
import connectToDb from "../src/config/database.js";
import Issue from "../src/models/issue.model.js";
import IssueEscalation from "../src/models/issue-escalation.model.js";
import EscalationAttempt from "../src/models/escalation-attempt.model.js";
import EscalationRule from "../src/models/escalation-rule.model.js";
import Notification from "../src/models/notification.model.js";
import {
    deleteIssue,
    updateIssue,
    updateIssueStatus,
} from "../src/controllers/issue.controller.js";
import {
    deleteAdminIssue,
    updateAdminIssueStatus,
} from "../src/controllers/admin.controller.js";

const deepClone = (obj) => structuredClone(obj);

const matchesCondition = (value, cond) => {
    if (cond === null) {
        return value == null;
    }
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, target] of Object.entries(cond)) {
            if (op === "$in") {
                if (!target.map(String).includes(String(value))) return false;
            } else if (op === "$nin") {
                if (target.map(String).includes(String(value))) return false;
            } else if (op === "$ne") {
                if (value === target) return false;
            } else if (op === "$exists") {
                const exists = value !== undefined;
                if (exists !== Boolean(target)) return false;
            } else if (op === "$gt") {
                if (value == null) return false;
                if (target instanceof Date || value instanceof Date) {
                    if (!(new Date(value) > new Date(target))) return false;
                } else if (!(value > target)) {
                    return false;
                }
            } else if (op === "$lt") {
                if (value == null) return false;
                if (target instanceof Date || value instanceof Date) {
                    if (!(new Date(value) < new Date(target))) return false;
                } else if (!(value < target)) {
                    return false;
                }
            } else if (op === "$lte") {
                if (value == null) return false;
                if (target instanceof Date || value instanceof Date) {
                    if (!(new Date(value) <= new Date(target))) return false;
                } else if (!(value <= target)) {
                    return false;
                }
            } else {
                if (String(value) !== String(cond)) return false;
            }
        }
        return true;
    }
    if (cond instanceof Date || value instanceof Date) {
        return value != null && new Date(value).getTime() === new Date(cond).getTime();
    }
    return String(value) === String(cond);
};

const matchesFilter = (doc, filter = {}) => {
    for (const [key, cond] of Object.entries(filter)) {
        if (key === "$or") {
            if (!cond.some((branch) => matchesFilter(doc, branch))) return false;
        } else if (key === "$and") {
            if (!cond.every((branch) => matchesFilter(doc, branch))) return false;
        } else if (!matchesCondition(doc[key], cond)) {
            return false;
        }
    }
    return true;
};

const applyUpdate = (doc, update = {}, isInsert = false) => {
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            doc[k] = v;
        }
    }
    if (isInsert && update.$setOnInsert) {
        for (const [k, v] of Object.entries(update.$setOnInsert)) {
            doc[k] = v;
        }
    }
    if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
            doc[k] = (doc[k] || 0) + v;
        }
    }
    if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
            if (!Array.isArray(doc[k])) doc[k] = [];
            doc[k].push(v);
        }
    }
};

const createInMemoryCollection = ({
    uniqueKeys = [],
    indexKeys = [],
    ttlKeys = [],
    defaults = {},
} = {}) => {
    let seq = 1;
    const rows = [];

    const checkUnique = (candidate, ignoreId = null) => {
        for (const keyFields of uniqueKeys) {
            const clash = rows.find(
                (r) =>
                    String(r._id) !== String(ignoreId) &&
                    keyFields.every((field) => String(r[field]) === String(candidate[field]))
            );
            if (clash) {
                const err = new Error("E11000 duplicate key error");
                err.code = 11000;
                throw err;
            }
        }
    };

    const wrapListQuery = (items) => {
        let result = [...items];
        const query = {
            sort(spec) {
                const entries = Object.entries(spec);
                result.sort((a, b) => {
                    for (const [field, dir] of entries) {
                        const av = a[field] instanceof Date ? a[field].getTime() : String(a[field]);
                        const bv = b[field] instanceof Date ? b[field].getTime() : String(b[field]);
                        if (av < bv) return -1 * dir;
                        if (av > bv) return 1 * dir;
                    }
                    return 0;
                });
                return query;
            },
            limit(n) {
                result = result.slice(0, n);
                return query;
            },
            select() {
                return query;
            },
            lean() {
                return Promise.resolve(result.map(deepClone));
            },
            then(resolve, reject) {
                return Promise.resolve(result.map(deepClone)).then(resolve, reject);
            },
        };
        return query;
    };

    const wrapSingleQuery = (item) => {
        const query = {
            select() {
                return query;
            },
            lean() {
                return Promise.resolve(item ? deepClone(item) : null);
            },
            then(resolve, reject) {
                return Promise.resolve(item ? deepClone(item) : null).then(resolve, reject);
            },
        };
        return query;
    };

    return {
        _rows: rows,
        schema: { options: { autoIndex: true } },
        collection: {
            async indexes() {
                return [
                    { key: { _id: 1 } },
                    ...uniqueKeys.map((fields) => ({
                        key: Object.fromEntries(fields.map((f) => [f, 1])),
                        unique: true,
                    })),
                    ...indexKeys.map((fields) => ({
                        key: Object.fromEntries(fields.map((f) => [f, 1])),
                        unique: false,
                    })),
                    ...ttlKeys.map(([field, expireAfterSeconds]) => ({
                        key: { [field]: 1 },
                        unique: false,
                        expireAfterSeconds,
                    })),
                ];
            },
        },
        async createIndexes() {},
        async create(doc) {
            const record = {
                _id: doc._id || `id-${seq++}`,
                ...deepClone(defaults),
                ...deepClone(doc),
            };
            checkUnique(record);
            rows.push(record);
            return deepClone(record);
        },
        find(filter = {}) {
            return wrapListQuery(rows.filter((r) => matchesFilter(r, filter)));
        },
        findById(id) {
            return wrapSingleQuery(rows.find((r) => String(r._id) === String(id)) || null);
        },
        findOne(filter = {}) {
            return wrapSingleQuery(rows.find((r) => matchesFilter(r, filter)) || null);
        },
        async findOneAndUpdate(filter, update, options = {}) {
            const idx = rows.findIndex((r) => matchesFilter(r, filter));
            if (idx === -1) {
                if (options.upsert) {
                    const base = { _id: `id-${seq++}`, ...deepClone(defaults) };
                    applyUpdate(base, update, true);
                    checkUnique(base);
                    rows.push(base);
                    return deepClone(base);
                }
                return null;
            }
            applyUpdate(rows[idx], update, false);
            checkUnique(rows[idx], rows[idx]._id);
            return deepClone(rows[idx]);
        },
        async updateOne(filter, update) {
            const idx = rows.findIndex((r) => matchesFilter(r, filter));
            if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
            applyUpdate(rows[idx], update, false);
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter, update) {
            let matchedCount = 0;
            let modifiedCount = 0;
            for (const row of rows) {
                if (matchesFilter(row, filter)) {
                    matchedCount += 1;
                    applyUpdate(row, update, false);
                    modifiedCount += 1;
                }
            }
            return { matchedCount, modifiedCount };
        },
        async deleteOne(filter) {
            const idx = rows.findIndex((r) => matchesFilter(r, filter));
            if (idx === -1) return { deletedCount: 0 };
            rows.splice(idx, 1);
            return { deletedCount: 1 };
        },
        async insertMany(docs) {
            const out = [];
            for (const doc of docs) out.push(await this.create(doc));
            return out;
        },
    };
};

const setupScenario = ({ issueOverrides = {}, escalationOverrides = {}, ruleOverrides = {} } = {}) => {
    const baseTime = new Date("2026-12-01T00:00:00.000Z");
    const dueTime = new Date("2026-12-01T12:00:00.000Z");

    const IssueModel = createInMemoryCollection();
    const IssueEscalationModel = createInMemoryCollection({
        uniqueKeys: [["issueId"]],
        indexKeys: [
            [
                "escalationStatus",
                "manualReconciliationRequired",
                "nextRetryAt",
                "nextEscalationAt",
            ],
            ["escalationStatus", "dueAt", "_id"],
        ],
        defaults: {
            currentLevel: 0,
            escalationEpoch: 1,
            history: [],
            escalationStatus: "active",
            assignedRepresentative: null,
        },
    });
    const EscalationRuleModel = createInMemoryCollection({
        uniqueKeys: [["category", "priority"]],
    });
    const EscalationAttemptModel = createInMemoryCollection({
        uniqueKeys: [["escalationId", "level"]],
        indexKeys: [["status", "escalationCommitted"]],
        defaults: { attemptCount: 1, escalationEpoch: 1, escalationCommitted: false },
    });
    const WorkerLockModel = createInMemoryCollection({
        uniqueKeys: [["name"]],
        ttlKeys: [["expiresAt", 0]],
    });
    const NotificationModel = createInMemoryCollection();
    const UserModel = createInMemoryCollection();

    const issue = {
        _id: "issue-1",
        title: "Broken water main",
        category: "Water",
        priority: "High",
        status: "In Progress",
        location: "Main Road",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdBy: "user-1",
        createdAt: baseTime,
        ...issueOverrides,
    };
    const rule = {
        _id: "rule-1",
        category: "Water",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [
            { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
        ],
        ...ruleOverrides,
    };
    const escalation = {
        _id: "esc-1",
        issueId: "issue-1",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: dueTime,
        nextEscalationAt: dueTime,
        escalationStatus: "active",
        history: [],
        lastEscalatedAt: null,
        resolvedAt: null,
        ...escalationOverrides,
    };

    IssueModel._rows.push(issue);
    EscalationRuleModel._rows.push(rule);
    IssueEscalationModel._rows.push(escalation);

    const lookupRepresentativesFn = async () => ({
        mappingStatus: "available",
        matches: [
            {
                kind: "ward",
                status: "matched",
                representatives: [
                    {
                        id: "rep-1",
                        name: "Ward Officer A",
                        officeType: "Ward Councillor",
                        officialContacts: [{ type: "email", value: "ward@example.gov.in" }],
                    },
                ],
            },
            {
                kind: "municipal",
                status: "matched",
                representatives: [
                    {
                        id: "rep-2",
                        name: "Municipal Chief",
                        officeType: "Municipal Officer",
                        officialContacts: [{ type: "email", value: "municipal@example.gov.in" }],
                    },
                ],
            },
        ],
    });

    return {
        baseTime,
        dueTime,
        IssueModel,
        IssueEscalationModel,
        EscalationRuleModel,
        EscalationAttemptModel,
        WorkerLockModel,
        NotificationModel,
        UserModel,
        lookupRepresentativesFn,
    };
};

test("1. Worker crashes before email sending (stale reserved attempt) recovers cleanly and sends once", async () => {
    const env = setupScenario();
    let emailCalls = 0;
    const crashedTime = new Date("2026-12-01T12:01:00.000Z");

    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "reserved",
        ownerId: "dead-worker",
        leaseExpiresAt: new Date("2026-12-01T12:03:00.000Z"),
        reservedAt: crashedTime,
    });

    const recoverNow = new Date("2026-12-01T12:05:00.000Z");
    const result = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        recoverNow,
        {
            ...env,
            nowFn: () => recoverNow,
            ownerId: "worker-2",
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "gmail-msg-1" };
            },
        }
    );

    assert.equal(result.outcome, "escalated");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].attemptCount, 2);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
});

test("2. Worker crashes after Gmail accepts the email (stale sending -> delivery_unknown; saved sent -> reconciles without resend)", async () => {
    // Variant A: crash while sending (before Gmail response recorded) -> conservatively delivery_unknown, no resend
    const envA = setupScenario();
    let emailCallsA = 0;

    await envA.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sending",
        ownerId: "crashed-worker",
        leaseExpiresAt: new Date("2026-12-01T12:03:00.000Z"),
        sendingStartedAt: new Date("2026-12-01T12:01:00.000Z"),
    });

    const recoverNow = new Date("2026-12-01T12:05:00.000Z");
    const resA = await processEscalationRecord(
        deepClone(envA.IssueEscalationModel._rows[0]),
        recoverNow,
        {
            ...envA,
            nowFn: () => recoverNow,
            sendEmailFn: async () => {
                emailCallsA += 1;
                return { id: "should-not-run" };
            },
        }
    );

    assert.equal(resA.outcome, "reconciled_stale_sending_as_delivery_unknown");
    assert.equal(emailCallsA, 0);
    assert.equal(envA.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(envA.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(envA.IssueEscalationModel._rows[0].escalationStatus, "overdue");

    // Variant B: crash after Gmail response saved as sent, before IssueEscalation updated -> reconciles without resend
    const envB = setupScenario();
    let emailCallsB = 0;

    await envB.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        gmailMessageId: "gmail-accepted-before-crash",
        escalationCommitted: false,
    });

    const resB = await processEscalationRecord(
        deepClone(envB.IssueEscalationModel._rows[0]),
        recoverNow,
        {
            ...envB,
            nowFn: () => recoverNow,
            sendEmailFn: async () => {
                emailCallsB += 1;
                return { id: "should-not-resend" };
            },
        }
    );

    assert.equal(resB.outcome, "escalated");
    assert.equal(emailCallsB, 0);
    assert.equal(envB.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(envB.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(envB.IssueEscalationModel._rows[0].escalationStatus, "escalated");
});

test("3. Gmail returns deliveryOutcomeUnknown -> marks delivery_unknown, halts automatic retries, does not advance level", async () => {
    const env = setupScenario();
    let emailCalls = 0;
    const now = new Date("2026-12-01T12:05:00.000Z");

    const res1 = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            sendEmailFn: async () => {
                emailCalls += 1;
                const err = new Error("Gmail gateway timeout");
                err.code = "gmail_api_request_failed";
                err.deliveryOutcomeUnknown = true;
                throw err;
            },
        }
    );

    assert.equal(res1.outcome, "delivery_unknown");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "overdue");

    // 7. Subsequent cycle must NOT retry delivery_unknown attempts
    const res2 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T12:15:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "should-never-resend" };
        },
    });

    assert.equal(emailCalls, 1);
    assert.equal(res2.checked, 0);
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
});

test("4. MongoDB commit fails after sendEmail succeeds -> preserves sent attempt and reconciles next cycle without resending", async () => {
    const env = setupScenario();
    let emailCalls = 0;
    const originalFindOneAndUpdate = env.IssueEscalationModel.findOneAndUpdate.bind(env.IssueEscalationModel);

    // Simulate transient MongoDB write failure on IssueEscalation commit after sendEmail succeeds
    env.IssueEscalationModel.findOneAndUpdate = async (filter, update, options) => {
        if (update.$set?.escalationStatus === "escalated") {
            throw new Error("Simulated MongoDB write failure after Gmail accepted email");
        }
        return originalFindOneAndUpdate(filter, update, options);
    };

    const now1 = new Date("2026-12-01T12:05:00.000Z");
    const res1 = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now1,
        {
            ...env,
            nowFn: () => now1,
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "gmail-sent-once" };
            },
        }
    );

    assert.equal(res1.outcome, "sent_commit_pending_reconciliation");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].gmailMessageId, "gmail-sent-once");
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, false);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);

    // Restore DB writes and run worker cycle again -> must finish escalation WITHOUT resending email
    env.IssueEscalationModel.findOneAndUpdate = originalFindOneAndUpdate;

    const now2 = new Date("2026-12-01T12:06:00.000Z");
    await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => now2,
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "must-not-resend" };
        },
    });

    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "escalated");
    assert.equal(
        env.IssueEscalationModel._rows[0].history.filter((h) => h.notificationStatus === "sent").length,
        1
    );
});

test("5. Two workers attempt the same escalation simultaneously -> unique index lets only one reserve and send email", async () => {
    const env = setupScenario();
    let emailCalls = 0;

    // Wrap create to yield a microtask after checking so both workers race into create simultaneously
    const originalCreate = env.EscalationAttemptModel.create.bind(env.EscalationAttemptModel);
    env.EscalationAttemptModel.create = async (doc) => {
        await Promise.resolve();
        return originalCreate(doc);
    };

    const now = new Date("2026-12-01T12:05:00.000Z");
    const escalationSnapshot = deepClone(env.IssueEscalationModel._rows[0]);

    const slowSendEmail = async () => {
        emailCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { id: "gmail-msg-concurrent" };
    };

    const [r1, r2] = await Promise.all([
        processEscalationRecord(deepClone(escalationSnapshot), now, {
            ...env,
            ownerId: "worker-A",
            nowFn: () => now,
            sendEmailFn: slowSendEmail,
        }),
        processEscalationRecord(deepClone(escalationSnapshot), now, {
            ...env,
            ownerId: "worker-B",
            nowFn: () => now,
            sendEmailFn: slowSendEmail,
        }),
    ]);

    const outcomes = [r1.outcome, r2.outcome].sort();
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows.length, 1);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.ok(outcomes.includes("escalated"));
});

test("6. Already sent attempts cannot be resent even if processEscalationRecord is invoked again at the same level", async () => {
    const env = setupScenario();
    let emailCalls = 0;

    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        gmailMessageId: "gmail-already-sent",
        escalationCommitted: true,
        committedAt: new Date("2026-12-01T12:02:01.000Z"),
    });

    const now = new Date("2026-12-01T12:05:00.000Z");
    const res = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "duplicate" };
            },
        }
    );

    assert.equal(emailCalls, 0);
    assert.equal(res.outcome, "skipped_already_sent");
});

test("7. delivery_unknown attempts are never automatically retried or escalated across worker cycles", async () => {
    const env = setupScenario();
    let emailCalls = 0;

    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "delivery_unknown",
        errorCode: "gmail_api_request_failed",
        errorMessage: "Timeout waiting for Gmail response",
    });

    const res = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T14:00:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "must-not-retry" };
        },
    });

    assert.equal(emailCalls, 0);
    assert.equal(res.checked, 1);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
});

test("8. Confirmed failures mark failed with retry backoff and succeed cleanly after backoff expires", async () => {
    const env = setupScenario();
    let emailCalls = 0;
    let shouldFail = true;

    const sendEmailMock = async () => {
        emailCalls += 1;
        if (shouldFail) {
            const err = new Error("401 invalid_grant");
            err.code = "oauth_authorization_failed";
            err.deliveryOutcomeUnknown = false;
            throw err;
        }
        return { id: "gmail-recovered" };
    };

    const t1 = new Date("2026-12-01T12:05:00.000Z");
    const res1 = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        t1,
        { ...env, nowFn: () => t1, retryBaseMs: 5 * 60 * 1000, sendEmailFn: sendEmailMock }
    );

    assert.equal(res1.outcome, "failed_notification");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "failed");
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "overdue");

    // 2 minutes later (before 5m backoff expires) -> must skip without hitting Gmail
    const t2 = new Date("2026-12-01T12:07:00.000Z");
    const res2 = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        t2,
        { ...env, nowFn: () => t2, retryBaseMs: 5 * 60 * 1000, sendEmailFn: sendEmailMock }
    );

    assert.equal(res2.outcome, "skipped_retry_backoff");
    assert.equal(emailCalls, 1);

    // 6 minutes later (after backoff expires) -> Gmail fixed -> reclaims failed attempt & escalates
    shouldFail = false;
    const t3 = new Date("2026-12-01T12:11:00.000Z");
    const res3 = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        t3,
        { ...env, nowFn: () => t3, retryBaseMs: 5 * 60 * 1000, sendEmailFn: sendEmailMock }
    );

    assert.equal(res3.outcome, "escalated");
    assert.equal(emailCalls, 2);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].attemptCount, 2);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "escalated");
});

const createMockIndexedModel = ({
    name,
    initialIndexes = [],
    autoIndex = true,
    onCreateIndexes = null,
}) => {
    const indexes = deepClone(initialIndexes);
    return {
        modelName: name,
        schema: { options: { autoIndex } },
        collection: {
            async indexes() {
                return deepClone(indexes);
            },
        },
        async createIndexes() {
            if (onCreateIndexes) {
                onCreateIndexes(indexes);
            }
        },
    };
};

test("9. Missing unique index causes worker startup to fail safely (autoIndex disabled and post-create failure)", async () => {
    const validLockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [
            { key: { name: 1 }, unique: true },
            { key: { expiresAt: 1 }, unique: false, expireAfterSeconds: 0 },
        ],
    });
    const validEscalationModel = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [
            { key: { issueId: 1 }, unique: true },
            {
                key: {
                    escalationStatus: 1,
                    manualReconciliationRequired: 1,
                    nextRetryAt: 1,
                    nextEscalationAt: 1,
                },
                unique: false,
            },
            {
                key: { escalationStatus: 1, dueAt: 1, _id: 1 },
                unique: false,
            },
        ],
    });
    const validRuleModel = createMockIndexedModel({
        name: "EscalationRule",
        initialIndexes: [{ key: { category: 1, priority: 1 }, unique: true }],
    });

    // Case A: autoIndex disabled & unique compound index missing on EscalationAttempt
    let createAttempted = false;
    const missingAttemptDisabled = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [
            { key: { escalationId: 1, level: 1 }, unique: false },
            { key: { status: 1, escalationCommitted: 1 }, unique: false },
        ],
        autoIndex: false,
        onCreateIndexes: () => {
            createAttempted = true;
        },
    });

    await assert.rejects(
        () =>
            startAutomaticEscalationWorker({
                intervalMs: 60_000,
                EscalationAttemptModel: missingAttemptDisabled,
                WorkerLockModel: validLockModel,
                IssueEscalationModel: validEscalationModel,
                EscalationRuleModel: validRuleModel,
            }),
        /autoIndex is disabled/i
    );
    assert.equal(createAttempted, false);

    // Case B: autoIndex enabled, but createIndexes() still fails to produce a unique index on WorkerLock
    const brokenLockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [],
        autoIndex: true,
        onCreateIndexes: () => {
            // Simulate silent non-unique / failed creation
        },
    });
    const validAttemptModel = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [
            { key: { escalationId: 1, level: 1 }, unique: true },
            { key: { status: 1, escalationCommitted: 1 }, unique: false },
        ],
    });

    await assert.rejects(
        () =>
            ensureEscalationWorkerIndexes({
                EscalationAttemptModel: validAttemptModel,
                WorkerLockModel: brokenLockModel,
                IssueEscalationModel: validEscalationModel,
                EscalationRuleModel: validRuleModel,
            }),
        /could not be verified/i
    );
});

test("10. Existing required unique indexes allow worker startup cleanly even when autoIndex is disabled", async () => {
    const attemptModel = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [
            { key: { _id: 1 } },
            { key: { escalationId: 1, level: 1 }, unique: true },
            { key: { status: 1, escalationCommitted: 1 }, unique: false },
        ],
        autoIndex: false,
    });
    const lockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [
            { key: { _id: 1 } },
            { key: { name: 1 }, unique: true },
            { key: { expiresAt: 1 }, unique: false, expireAfterSeconds: 0 },
        ],
        autoIndex: false,
    });
    const issueEscalationModel = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [
            { key: { _id: 1 } },
            { key: { issueId: 1 }, unique: true },
            {
                key: {
                    escalationStatus: 1,
                    manualReconciliationRequired: 1,
                    nextRetryAt: 1,
                    nextEscalationAt: 1,
                },
                unique: false,
            },
            { key: { escalationStatus: 1, dueAt: 1, _id: 1 }, unique: false },
        ],
        autoIndex: false,
    });
    const ruleModel = createMockIndexedModel({
        name: "EscalationRule",
        initialIndexes: [
            { key: { _id: 1 } },
            { key: { category: 1, priority: 1 }, unique: true },
        ],
        autoIndex: false,
    });

    const worker = await startAutomaticEscalationWorker({
        intervalMs: 60_000,
        EscalationAttemptModel: attemptModel,
        WorkerLockModel: lockModel,
        IssueEscalationModel: issueEscalationModel,
        EscalationRuleModel: ruleModel,
    });

    assert.equal(typeof worker.stop, "function");
    await worker.stop();
});

test("11. Issue resolved before reconcileSentAttempt runs stays resolved with null nextEscalationAt", async () => {
    const env = setupScenario();
    const sentAttempt = await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        gmailMessageId: "gmail-sent-race",
        escalationCommitted: false,
    });

    // Simulate admin resolving the issue directly in DB while worker holds stale in-memory issue snapshot
    const staleIssueSnapshot = deepClone(env.IssueModel._rows[0]);
    const staleEscalationSnapshot = deepClone(env.IssueEscalationModel._rows[0]);
    env.IssueModel._rows[0].status = "Resolved";

    const reconcileNow = new Date("2026-12-01T12:03:00.000Z");
    const result = await reconcileSentAttempt(
        {
            escalation: staleEscalationSnapshot,
            issue: staleIssueSnapshot,
            rule: deepClone(env.EscalationRuleModel._rows[0]),
            nextLevel: { level: 1, afterHours: 12 },
            sentAttempt,
            now: reconcileNow,
        },
        env
    );

    assert.equal(result.outcome, "reconciled_resolved");
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "resolved");
    assert.equal(env.IssueEscalationModel._rows[0].nextEscalationAt, null);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
});

test("12. Cancelled or exhausted escalation is never overwritten during reconcileSentAttempt", async () => {
    for (const terminalStatus of ["cancelled", "exhausted"]) {
        const env = setupScenario({
            escalationOverrides: {
                escalationStatus: terminalStatus,
                nextEscalationAt: null,
                currentLevel: 0,
            },
        });
        const sentAttempt = await env.EscalationAttemptModel.create({
            escalationId: "esc-1",
            issueId: "issue-1",
            level: 1,
            officeType: "Ward Councillor",
            representativeId: "rep-1",
            recipientEmail: "ward@example.gov.in",
            status: "sent",
            sentAt: new Date("2026-12-01T12:02:00.000Z"),
            escalationCommitted: false,
        });

        const res = await reconcileSentAttempt(
            {
                escalation: {
                    ...deepClone(env.IssueEscalationModel._rows[0]),
                    escalationStatus: "active", // stale caller snapshot
                },
                issue: deepClone(env.IssueModel._rows[0]),
                rule: deepClone(env.EscalationRuleModel._rows[0]),
                nextLevel: { level: 1, afterHours: 12 },
                sentAttempt,
                now: new Date("2026-12-01T12:03:00.000Z"),
            },
            env
        );

        assert.equal(res.outcome, "skipped_already_sent");
        assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, terminalStatus);
        assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
        assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    }
});

test("13. A newer currentLevel on IssueEscalation is never overwritten by older sent attempt reconciliation", async () => {
    const newerEscalatedAt = new Date("2026-12-02T00:05:00.000Z");
    const env = setupScenario({
        escalationOverrides: {
            currentLevel: 2,
            escalationStatus: "escalated",
            assignedRepresentative: "rep-2",
            lastEscalatedAt: newerEscalatedAt,
            nextEscalationAt: null,
        },
    });
    const oldSentAttempt = await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        escalationCommitted: false,
    });

    const res = await reconcileSentAttempt(
        {
            escalation: {
                ...deepClone(env.IssueEscalationModel._rows[0]),
                currentLevel: 0, // stale snapshot before Level 2 happened
                escalationStatus: "active",
            },
            issue: deepClone(env.IssueModel._rows[0]),
            rule: deepClone(env.EscalationRuleModel._rows[0]),
            nextLevel: { level: 1, afterHours: 12 },
            sentAttempt: oldSentAttempt,
            now: new Date("2026-12-02T00:10:00.000Z"),
        },
        env
    );

    assert.equal(res.outcome, "skipped_already_sent");
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 2);
    assert.equal(env.IssueEscalationModel._rows[0].assignedRepresentative, "rep-2");
    assert.equal(
        env.IssueEscalationModel._rows[0].lastEscalatedAt.getTime(),
        newerEscalatedAt.getTime()
    );
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
});

test("14. Repeated and concurrent reconcileSentAttempt calls do not duplicate sent history entries", async () => {
    const env = setupScenario();
    const sentAttempt = await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        escalationCommitted: false,
    });

    const escSnap = deepClone(env.IssueEscalationModel._rows[0]);
    const issueSnap = deepClone(env.IssueModel._rows[0]);
    const ruleSnap = deepClone(env.EscalationRuleModel._rows[0]);
    const now = new Date("2026-12-01T12:03:00.000Z");

    // Two concurrent reconciliations racing on level 1
    const [r1, r2] = await Promise.all([
        reconcileSentAttempt(
            {
                escalation: escSnap,
                issue: issueSnap,
                rule: ruleSnap,
                nextLevel: { level: 1, afterHours: 12 },
                sentAttempt: deepClone(sentAttempt),
                now,
            },
            env
        ),
        reconcileSentAttempt(
            {
                escalation: escSnap,
                issue: issueSnap,
                rule: ruleSnap,
                nextLevel: { level: 1, afterHours: 12 },
                sentAttempt: deepClone(sentAttempt),
                now,
            },
            env
        ),
    ]);

    // Third repeated call
    const r3 = await reconcileSentAttempt(
        {
            escalation: escSnap,
            issue: issueSnap,
            rule: ruleSnap,
            nextLevel: { level: 1, afterHours: 12 },
            sentAttempt: deepClone(env.EscalationAttemptModel._rows[0]),
            now,
        },
        env
    );

    const outcomes = [r1.outcome, r2.outcome].sort();
    assert.ok(outcomes.includes("escalated"));
    assert.equal(r3.outcome, "skipped_already_sent");

    const sentEntries = env.IssueEscalationModel._rows[0].history.filter(
        (h) => h.level === 1 && h.notificationStatus === "sent"
    );
    assert.equal(sentEntries.length, 1);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
});

test("15. Future nextRetryAt records are skipped by main worker query and do not starve pending complaints", async () => {
    const env = setupScenario();
    const retryFuture = new Date("2026-12-01T12:20:00.000Z");

    // Put esc-1 in confirmed failure backoff with older nextEscalationAt
    env.IssueEscalationModel._rows[0].nextRetryAt = retryFuture;
    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "failed",
        nextRetryAt: retryFuture,
    });

    // Add second valid eligible complaint (newer nextEscalationAt)
    await env.IssueModel.create({
        _id: "issue-2",
        title: "Drainage blockage",
        category: "Water",
        priority: "High",
        status: "Reported",
        location: "Park Street",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdBy: "user-2",
        createdAt: env.baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-2",
        issueId: "issue-2",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: env.dueTime,
        nextEscalationAt: new Date("2026-12-01T12:01:00.000Z"),
        escalationStatus: "active",
    });

    const emailedIssues = [];
    const cycleNow = new Date("2026-12-01T12:05:00.000Z");

    // With maxRecords: 1, esc-1 MUST be skipped in query so esc-2 gets processed without starvation
    const summary = await runAutomaticEscalationCycle({
        ...env,
        maxRecords: 1,
        nowFn: () => cycleNow,
        sendEmailFn: async ({ text }) => {
            emailedIssues.push(text);
            return { id: "gmail-issue-2" };
        },
    });

    assert.equal(summary.checked, 1);
    assert.equal(summary.escalated, 1);
    assert.equal(emailedIssues.length, 1);
    assert.match(emailedIssues[0], /Drainage blockage/);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.IssueEscalationModel._rows[1].currentLevel, 1);
});

test("16. Eligible failed retry executes only after nextRetryAt, keeps same level and single attempt record", async () => {
    const env = setupScenario();
    let emailCalls = 0;
    let shouldFail = true;

    const t1 = new Date("2026-12-01T12:05:00.000Z");
    await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => t1,
        retryBaseMs: 5 * 60 * 1000,
        sendEmailFn: async () => {
            emailCalls += 1;
            if (shouldFail) {
                const err = new Error("403 forbidden");
                err.code = "gmail_api_forbidden";
                err.deliveryOutcomeUnknown = false;
                throw err;
            }
            return { id: "gmail-retry-success" };
        },
    });

    assert.equal(emailCalls, 1);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.ok(env.IssueEscalationModel._rows[0].nextRetryAt instanceof Date);

    // Before nextRetryAt (t1 + 4m) -> query skips record completely
    const t2 = new Date("2026-12-01T12:09:00.000Z");
    const skippedSummary = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => t2,
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "should-not-run" };
        },
    });
    assert.equal(skippedSummary.checked, 0);
    assert.equal(emailCalls, 1);

    // After nextRetryAt (t1 + 6m) -> retries at level 1 using same attempt record and clears nextRetryAt
    shouldFail = false;
    const t3 = new Date("2026-12-01T12:11:00.000Z");
    const retrySummary = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => t3,
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "gmail-retry-ok" };
        },
    });

    assert.equal(retrySummary.escalated, 1);
    assert.equal(emailCalls, 2);
    assert.equal(env.EscalationAttemptModel._rows.length, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].attemptCount, 2);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.IssueEscalationModel._rows[0].nextRetryAt, null);
});

test("17. Stale owner cannot update or overwrite another worker's active reservation or sending attempt", async () => {
    const env = setupScenario();
    const now = new Date("2026-12-01T12:05:00.000Z");
    const originalFindOneAndUpdate = env.EscalationAttemptModel.findOneAndUpdate.bind(
        env.EscalationAttemptModel
    );

    let workerAAttackResult = null;
    let triggerWorkerBReclaim = false;

    // Intercept Worker A right as it tries to transition reserved -> sending so its lease is already stolen by Worker B
    env.EscalationAttemptModel.findOneAndUpdate = async (filter, update, options) => {
        if (filter.ownerId === "worker-old" && filter.status === "reserved" && !triggerWorkerBReclaim) {
            triggerWorkerBReclaim = true;
            // Simulate Worker A's lease having expired & Worker B reclaiming + holding active sending lease
            env.EscalationAttemptModel._rows[0].ownerId = "worker-active";
            env.EscalationAttemptModel._rows[0].status = "sending";
            env.EscalationAttemptModel._rows[0].leaseExpiresAt = new Date(now.getTime() + 60_000);
        }
        return originalFindOneAndUpdate(filter, update, options);
    };

    let workerASentEmails = 0;
    workerAAttackResult = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            ownerId: "worker-old",
            nowFn: () => now,
            sendEmailFn: async () => {
                workerASentEmails += 1;
                return { id: "must-never-send" };
            },
        }
    );

    assert.equal(workerASentEmails, 0);
    assert.equal(workerAAttackResult.outcome, "skipped_attempt_lost_ownership");
    // Worker B's active reservation/sending state remains completely intact
    assert.equal(env.EscalationAttemptModel._rows[0].ownerId, "worker-active");
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sending");

    // Second worker calling processEscalationRecord while Worker B is active also cannot reclaim active lease
    const concurrentCheck = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        { ...env, ownerId: "worker-C", nowFn: () => now }
    );
    assert.equal(concurrentCheck.outcome, "skipped_attempt_in_progress");
    assert.equal(env.EscalationAttemptModel._rows[0].ownerId, "worker-active");
});

test("18. Expired sending attempts transition to delivery_unknown and are never resent on subsequent cycles", async () => {
    const env = setupScenario();
    let emailCalls = 0;

    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sending",
        ownerId: "crashed-worker",
        leaseExpiresAt: new Date("2026-12-01T12:03:00.000Z"),
    });

    const cycle1 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T12:05:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "should-not-run" };
        },
    });

    assert.equal(emailCalls, 0);
    assert.equal(cycle1.checked, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);

    const cycle2 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T12:15:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "should-never-resend" };
        },
    });

    assert.equal(emailCalls, 0);
    assert.equal(cycle2.checked, 0);
});

test("19. Gmail timeout aborts via AbortSignal, persists delivery_unknown, and halts retries", async () => {
    const env = setupScenario();
    let capturedSignal = null;
    const now = new Date("2026-12-01T12:05:00.000Z");

    const res = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            sendTimeoutMs: 25,
            attemptLeaseMs: 500,
            heartbeatIntervalMs: 1000,
            sendEmailFn: ({ signal }) => {
                capturedSignal = signal;
                return new Promise(() => {
                    // Hung transport until AbortController fires
                });
            },
        }
    );

    assert.equal(res.outcome, "delivery_unknown");
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(env.EscalationAttemptModel._rows[0].errorCode, "gmail_request_timeout");
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
});

test("20. Lock heartbeat renews WorkerLock during active operation and aborts safely on lock loss", async () => {
    // Subcase A: Heartbeat renews WorkerLock and Attempt lease while slow sendEmailFn completes
    const envA = setupScenario();
    const originalLockUpdates = [];
    const origLockUpdateOne = envA.WorkerLockModel.updateOne.bind(envA.WorkerLockModel);
    envA.WorkerLockModel.updateOne = async (filter, update) => {
        originalLockUpdates.push(update.$set.lockedUntil);
        return origLockUpdateOne(filter, update);
    };

    const attemptLeaseUpdates = [];
    const origAttemptFindUpdate = envA.EscalationAttemptModel.findOneAndUpdate.bind(
        envA.EscalationAttemptModel
    );
    envA.EscalationAttemptModel.findOneAndUpdate = async (filter, update, options) => {
        if (filter.status === "sending" && update.$set?.leaseExpiresAt) {
            attemptLeaseUpdates.push(update.$set.leaseExpiresAt);
        }
        return origAttemptFindUpdate(filter, update, options);
    };

    const resA = await runAutomaticEscalationCycle({
        ...envA,
        lockLeaseMs: 90,
        attemptLeaseMs: 90,
        heartbeatIntervalMs: 25,
        sendTimeoutMs: 500,
        sendEmailFn: async () => {
            await new Promise((resolve) => setTimeout(resolve, 95));
            return { id: "slow-gmail-ok" };
        },
    });

    assert.equal(resA.escalated, 1);
    assert.ok(originalLockUpdates.length >= 2, "expected lock heartbeat renewals");
    assert.ok(attemptLeaseUpdates.length >= 2, "expected sending-attempt heartbeat renewals");
    assert.equal(envA.WorkerLockModel._rows.length, 0, "expected lock released on cycle end");

    // Subcase B: Mid-cycle lock loss stops batch cleanly without deleting another owner's lock
    const envB = setupScenario();
    await envB.IssueModel.create({
        _id: "issue-2",
        title: "Second issue",
        category: "Water",
        priority: "High",
        status: "Reported",
        location: "Elm Street",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdBy: "user-2",
        createdAt: envB.baseTime,
    });
    await envB.IssueEscalationModel.create({
        _id: "esc-2",
        issueId: "issue-2",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: envB.dueTime,
        nextEscalationAt: new Date("2026-12-01T12:01:00.000Z"),
        escalationStatus: "active",
    });

    let emailsSentB = 0;
    const resB = await runAutomaticEscalationCycle({
        ...envB,
        heartbeatIntervalMs: 5000,
        sendEmailFn: async () => {
            emailsSentB += 1;
            // Hijack WorkerLock to another owner while first record finishes
            envB.WorkerLockModel._rows[0].ownerId = "other-instance";
            return { id: "first-only" };
        },
    });

    assert.equal(emailsSentB, 1);
    assert.equal(resB.checked, 1);
    assert.equal(envB.IssueEscalationModel._rows[1].currentLevel, 0);
    assert.equal(
        envB.WorkerLockModel._rows[0].ownerId,
        "other-instance",
        "must not delete another owner's WorkerLock"
    );
});

test("21. Graceful stop() prevents new records from starting and rejects new cycle scheduling", async () => {
    const env = setupScenario();
    await env.IssueModel.create({
        _id: "issue-2",
        title: "Queued complaint",
        category: "Water",
        priority: "High",
        status: "Reported",
        location: "2nd Ave",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdBy: "user-2",
        createdAt: env.baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-2",
        issueId: "issue-2",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: env.dueTime,
        nextEscalationAt: new Date("2026-12-01T12:01:00.000Z"),
        escalationStatus: "active",
    });

    let sendCalls = 0;
    let firstLookupStarted;
    const firstLookupGate = new Promise((resolve) => {
        firstLookupStarted = resolve;
    });
    let allowLookupFinish;
    const lookupResume = new Promise((resolve) => {
        allowLookupFinish = resolve;
    });

    const worker = await startAutomaticEscalationWorker({
        ...env,
        intervalMs: 60_000,
        runOnStart: true,
        lookupRepresentativesFn: async () => {
            firstLookupStarted();
            await lookupResume;
            return env.lookupRepresentativesFn();
        },
        sendEmailFn: async () => {
            sendCalls += 1;
            return { id: "should-not-send-during-shutdown" };
        },
    });

    await firstLookupGate;
    const stopPromise = worker.stop();
    allowLookupFinish();
    await stopPromise;

    assert.equal(sendCalls, 0);
    assert.equal(env.EscalationAttemptModel._rows.length, 0);
    assert.equal(env.WorkerLockModel._rows.length, 0);

    const postStopCycle = await runAutomaticEscalationCycle({
        ...env,
        shouldStopFn: () => true,
        sendEmailFn: async () => {
            sendCalls += 1;
            return { id: "should-not-run" };
        },
    });
    assert.equal(postStopCycle.skipped, "shutting_down");
    assert.equal(sendCalls, 0);
});

test("22. Concurrent stop() calls wait for in-flight send to finish cleanly and release WorkerLock", async () => {
    const env = setupScenario();
    let sendStartedResolve;
    const sendStarted = new Promise((resolve) => {
        sendStartedResolve = resolve;
    });
    let finishSendResolve;
    const finishSend = new Promise((resolve) => {
        finishSendResolve = resolve;
    });

    let emailsSent = 0;
    const worker = await startAutomaticEscalationWorker({
        ...env,
        intervalMs: 60_000,
        runOnStart: true,
        sendEmailFn: async () => {
            emailsSent += 1;
            sendStartedResolve();
            await finishSend;
            return { id: "completed-before-shutdown" };
        },
    });

    await sendStarted;
    assert.equal(env.WorkerLockModel._rows.length, 1);

    // Concurrent stop() calls while sendEmail is actively in flight
    let lockCountBeforeFinish = env.WorkerLockModel._rows.length;
    assert.equal(lockCountBeforeFinish, 1);

    const stopAll = Promise.all([worker.stop(), worker.stop()]);
    finishSendResolve();
    await stopAll;

    assert.equal(emailsSent, 1);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.WorkerLockModel._rows.length, 0);
});

test("23. resolveIssueEscalation and cancelIssueEscalation clear timers safely and never overwrite terminal states", async () => {
    const now = new Date("2026-12-01T15:00:00.000Z");
    const IssueEscalationModel = createInMemoryCollection({
        uniqueKeys: [["issueId"]],
        indexKeys: [[
            "escalationStatus",
            "manualReconciliationRequired",
            "nextRetryAt",
            "nextEscalationAt",
        ]],
    });

    const escActive = await IssueEscalationModel.create({
        _id: "esc-active",
        issueId: "issue-active",
        ruleId: "rule-1",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-02T00:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T15:05:00.000Z"),
        manualReconciliationRequired: true,
        escalationStatus: "escalated",
        resolvedAt: null,
        history: [],
    });
    await IssueEscalationModel.create({
        _id: "esc-cancelled",
        issueId: "issue-cancelled",
        ruleId: "rule-1",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: null,
        escalationStatus: "cancelled",
        resolvedAt: null,
        history: [],
    });
    await IssueEscalationModel.create({
        _id: "esc-exhausted",
        issueId: "issue-exhausted",
        ruleId: "rule-1",
        currentLevel: 2,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: null,
        escalationStatus: "exhausted",
        resolvedAt: null,
        history: [],
    });
    await IssueEscalationModel.create({
        _id: "esc-to-cancel",
        issueId: "issue-to-cancel",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T18:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T15:10:00.000Z"),
        manualReconciliationRequired: true,
        escalationStatus: "overdue",
        resolvedAt: null,
        history: [],
    });

    const resolvedDoc = await resolveIssueEscalation("issue-active", { IssueEscalationModel, now });
    assert.equal(resolvedDoc.escalationStatus, "resolved");
    assert.equal(resolvedDoc.nextEscalationAt, null);
    assert.equal(resolvedDoc.nextRetryAt, null);
    assert.equal(resolvedDoc.manualReconciliationRequired, false);
    assert.equal(new Date(resolvedDoc.resolvedAt).getTime(), now.getTime());

    // Terminal states ("cancelled", "exhausted", "resolved") must never be overwritten
    assert.equal(await resolveIssueEscalation("issue-cancelled", { IssueEscalationModel, now }), null);
    assert.equal(await resolveIssueEscalation("issue-exhausted", { IssueEscalationModel, now }), null);
    assert.equal(await resolveIssueEscalation("issue-active", { IssueEscalationModel, now }), null);
    assert.equal(IssueEscalationModel._rows.find((r) => r._id === "esc-cancelled").escalationStatus, "cancelled");
    assert.equal(IssueEscalationModel._rows.find((r) => r._id === "esc-exhausted").escalationStatus, "exhausted");

    const cancelledDoc = await cancelIssueEscalation("issue-to-cancel", { IssueEscalationModel });
    assert.equal(cancelledDoc.escalationStatus, "cancelled");
    assert.equal(cancelledDoc.nextEscalationAt, null);
    assert.equal(cancelledDoc.nextRetryAt, null);
    assert.equal(cancelledDoc.manualReconciliationRequired, false);

    // Late in-flight worker sent-attempt reconciliation cannot undo resolved state
    const env = setupScenario({ issueOverrides: { status: "In Progress" } });
    const sentAttempt = await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: now,
        gmailMessageId: "late-race-msg",
        escalationCommitted: false,
    });
    const staleEscSnapshot = deepClone(env.IssueEscalationModel._rows[0]);
    const staleIssueSnapshot = deepClone(env.IssueModel._rows[0]);
    await resolveIssueEscalation("issue-1", { IssueEscalationModel: env.IssueEscalationModel, now });
    env.IssueModel._rows[0].status = "Resolved";

    const raceResult = await reconcileSentAttempt(
        {
            escalation: staleEscSnapshot,
            issue: staleIssueSnapshot,
            rule: deepClone(env.EscalationRuleModel._rows[0]),
            nextLevel: { level: 1, afterHours: 12 },
            sentAttempt,
            now: new Date("2026-12-01T15:01:00.000Z"),
        },
        env
    );
    assert.equal(raceResult.outcome, "reconciled_resolved");
    assert.equal(env.IssueEscalationModel._rows[0].escalationStatus, "resolved");
    assert.equal(env.IssueEscalationModel._rows[0].nextEscalationAt, null);
    assert.equal(env.IssueEscalationModel._rows[0].nextRetryAt, null);
    assert.ok(escActive);
});

test("24. syncIssueEscalationOnMutation handles category/priority rule changes, missing rule cancellation, and post-change exhaustion", async () => {
    const baseTime = new Date("2026-12-01T00:00:00.000Z");
    const EscalationRuleModel = createInMemoryCollection();
    const IssueEscalationModel = createInMemoryCollection({ uniqueKeys: [["issueId"]] });

    await EscalationRuleModel.create({
        _id: "rule-urgent",
        category: "Water",
        priority: "Urgent",
        isActive: true,
        slaHours: 2,
        escalationLevels: [
            { level: 1, afterHours: 2, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 6, targetOfficeTypes: ["Municipal Officer"] },
        ],
    });
    await EscalationRuleModel.create({
        _id: "rule-one-level",
        category: "Water",
        priority: "Low",
        isActive: true,
        slaHours: 24,
        escalationLevels: [{ level: 1, afterHours: 24, targetOfficeTypes: ["Ward Councillor"] }],
    });

    // Subcase A: priority changed to Urgent where 2h SLA is already overdue at 3h
    await IssueEscalationModel.create({
        _id: "esc-a",
        issueId: "issue-a",
        ruleId: "rule-old",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T04:00:00.000Z"),
        escalationStatus: "active",
    });
    const syncedA = await syncIssueEscalationOnMutation(
        { _id: "issue-a", category: "Water", priority: "Urgent", status: "In Progress", createdAt: baseTime },
        {
            priorityChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            now: new Date("2026-12-01T03:00:00.000Z"),
        }
    );
    assert.equal(syncedA.ruleId, "rule-urgent");
    assert.equal(syncedA.escalationStatus, "overdue");
    assert.equal(new Date(syncedA.dueAt).toISOString(), "2026-12-01T02:00:00.000Z");
    assert.equal(new Date(syncedA.nextEscalationAt).toISOString(), "2026-12-01T02:00:00.000Z");
    assert.equal(syncedA.nextRetryAt, null);

    // Subcase B: category changed to a category with no matching active rule -> cancel safely
    const cancelledB = await syncIssueEscalationOnMutation(
        { _id: "issue-a", category: "Other", priority: "Urgent", status: "In Progress", createdAt: baseTime },
        {
            categoryChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            now: new Date("2026-12-01T03:30:00.000Z"),
        }
    );
    assert.equal(cancelledB.escalationStatus, "cancelled");
    assert.equal(cancelledB.nextEscalationAt, null);
    assert.equal(cancelledB.nextRetryAt, null);

    // Subcase C: already at currentLevel=1, priority changes to a 1-level rule -> exhausted immediately
    await IssueEscalationModel.create({
        _id: "esc-c",
        issueId: "issue-c",
        ruleId: "rule-urgent",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T02:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T06:00:00.000Z"),
        nextRetryAt: null,
        escalationStatus: "escalated",
    });
    const exhaustedC = await syncIssueEscalationOnMutation(
        { _id: "issue-c", category: "Water", priority: "Low", status: "In Progress", createdAt: baseTime },
        {
            priorityChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            now: new Date("2026-12-01T04:00:00.000Z"),
        }
    );
    assert.equal(exhaustedC.ruleId, "rule-one-level");
    assert.equal(exhaustedC.escalationStatus, "exhausted");
    assert.equal(exhaustedC.nextEscalationAt, null);
    assert.equal(exhaustedC.nextRetryAt, null);
});

test("25. Overdue sweep marks dueAt < nextEscalationAt (and null-level rules) overdue once, never marks Resolved issues overdue, and escalates on schedule", async () => {
    const baseTime = new Date("2026-12-01T00:00:00.000Z");
    const env = setupScenario({
        escalationOverrides: {
            dueAt: new Date("2026-12-01T06:00:00.000Z"),
            nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
            nextRetryAt: new Date("2026-12-01T10:00:00.000Z"),
        },
        ruleOverrides: {
            slaHours: 6,
            escalationLevels: [
                { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
                { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
            ],
        },
    });

    // Record 2: rule with no escalation levels (nextEscalationAt: null), dueAt in past
    await env.EscalationRuleModel.create({
        _id: "rule-no-levels",
        category: "Roads",
        priority: "Low",
        isActive: true,
        slaHours: 4,
        escalationLevels: [],
    });
    await env.IssueModel.create({
        _id: "issue-no-levels",
        title: "Pothole",
        category: "Roads",
        priority: "Low",
        status: "In Progress",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdAt: baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-no-levels",
        issueId: "issue-no-levels",
        ruleId: "rule-no-levels",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T04:00:00.000Z"),
        nextEscalationAt: null,
        escalationStatus: "active",
        history: [],
    });

    // Record 3: Resolved issue whose dueAt passed should synchronize to resolved, NOT overdue
    await env.IssueModel.create({
        _id: "issue-resolved",
        title: "Fixed leak",
        category: "Water",
        priority: "High",
        status: "Resolved",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdAt: baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-resolved",
        issueId: "issue-resolved",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T05:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
        escalationStatus: "active",
        history: [],
    });

    // Record 4: Future SLA not yet due
    await env.IssueModel.create({
        _id: "issue-future",
        title: "Future issue",
        category: "Water",
        priority: "High",
        status: "In Progress",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdAt: baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-future",
        issueId: "issue-future",
        ruleId: "rule-1",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T14:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T16:00:00.000Z"),
        escalationStatus: "active",
        history: [],
    });

    let emailCalls = 0;
    const cycle1 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T08:00:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: `msg-${emailCalls}` };
        },
    });

    assert.equal(cycle1.overdueMarked, 2);
    assert.equal(cycle1.checked, 0);
    assert.equal(emailCalls, 0);

    const escGap = env.IssueEscalationModel._rows.find((r) => r._id === "esc-1");
    assert.equal(escGap.escalationStatus, "overdue");
    assert.equal(escGap.currentLevel, 0);
    assert.equal(new Date(escGap.nextEscalationAt).toISOString(), "2026-12-01T12:00:00.000Z");
    assert.equal(new Date(escGap.nextRetryAt).toISOString(), "2026-12-01T10:00:00.000Z");

    const escNoLevels = env.IssueEscalationModel._rows.find((r) => r._id === "esc-no-levels");
    assert.equal(escNoLevels.escalationStatus, "overdue");

    const escResolved = env.IssueEscalationModel._rows.find((r) => r._id === "esc-resolved");
    assert.equal(escResolved.escalationStatus, "resolved");
    assert.equal(escResolved.nextEscalationAt, null);

    const escFuture = env.IssueEscalationModel._rows.find((r) => r._id === "esc-future");
    assert.equal(escFuture.escalationStatus, "active");

    // Second sweep before nextEscalationAt must NOT re-process already-overdue records
    const cycle2 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T09:00:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: `msg-${emailCalls}` };
        },
    });
    assert.equal(cycle2.overdueMarked, 0);
    assert.equal(emailCalls, 0);

    // Once nextEscalationAt arrives (12:05), overdue record escalates cleanly to Level 1
    const cycle3 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-01T12:05:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: `msg-${emailCalls}` };
        },
    });
    assert.equal(cycle3.overdueMarked, 0);
    assert.equal(cycle3.escalated, 1);
    assert.equal(emailCalls, 1);
    assert.equal(escGap.escalationStatus, "escalated");
    assert.equal(escGap.currentLevel, 1);
});

test("26. Final escalation level transitions to exhausted, clears schedules, preserves sent history, and emits zero retries afterward", async () => {
    const level2Due = new Date("2026-12-02T00:00:00.000Z");
    const env = setupScenario({
        escalationOverrides: {
            currentLevel: 1,
            escalationStatus: "escalated",
            dueAt: new Date("2026-12-01T12:00:00.000Z"),
            nextEscalationAt: level2Due,
            lastEscalatedAt: new Date("2026-12-01T12:01:00.000Z"),
            history: [
                {
                    level: 1,
                    officeType: "Ward Councillor",
                    representativeId: "rep-1",
                    escalatedAt: new Date("2026-12-01T12:01:00.000Z"),
                    reason: "Level 1",
                    notificationStatus: "sent",
                },
            ],
        },
    });

    let emailCalls = 0;
    const cycle1Time = new Date("2026-12-02T00:05:00.000Z");
    const cycle1 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => cycle1Time,
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: `level2-${emailCalls}` };
        },
    });

    assert.equal(cycle1.exhausted, 1);
    assert.equal(cycle1.escalated, 0);
    assert.equal(emailCalls, 1);

    const esc = env.IssueEscalationModel._rows[0];
    assert.equal(esc.escalationStatus, "exhausted");
    assert.equal(esc.currentLevel, 2);
    assert.equal(esc.nextEscalationAt, null);
    assert.equal(esc.nextRetryAt, null);
    assert.equal(new Date(esc.lastEscalatedAt).getTime(), cycle1Time.getTime());
    assert.equal(esc.history.length, 2);
    assert.equal(esc.history[1].level, 2);
    assert.equal(esc.history[1].notificationStatus, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);

    // Subsequent cycles and even a stale direct call must not resend or advance beyond max level
    const cycle2 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-02T12:00:00.000Z"),
        sendEmailFn: async () => {
            emailCalls += 1;
            return { id: "unexpected-after-exhausted" };
        },
    });
    assert.equal(cycle2.checked, 0);
    assert.equal(emailCalls, 1);

    const directStale = await processEscalationRecord(
        {
            ...deepClone(esc),
            escalationStatus: "escalated",
            nextEscalationAt: level2Due,
        },
        new Date("2026-12-02T12:05:00.000Z"),
        {
            ...env,
            ownerId: "stale-worker",
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "unexpected-direct" };
            },
        }
    );
    assert.equal(directStale.outcome, "exhausted");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows.length, 1);

    const directAfterExhausted = await processEscalationRecord(
        deepClone(esc),
        new Date("2026-12-02T12:10:00.000Z"),
        {
            ...env,
            ownerId: "stale-worker-2",
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "unexpected-after-exhausted-direct" };
            },
        }
    );
    assert.notEqual(directAfterExhausted.outcome, "escalated");
    assert.equal(emailCalls, 1);
    assert.equal(env.EscalationAttemptModel._rows.length, 1);
});

test("27. Compound IssueEscalation query index is required when autoIndex is disabled and created once when enabled", async () => {
    const attemptModel = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [
            { key: { escalationId: 1, level: 1 }, unique: true },
            { key: { status: 1, escalationCommitted: 1 }, unique: false },
        ],
        autoIndex: false,
    });
    const lockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [
            { key: { name: 1 }, unique: true },
            { key: { expiresAt: 1 }, unique: false, expireAfterSeconds: 0 },
        ],
        autoIndex: false,
    });
    const ruleModel = createMockIndexedModel({
        name: "EscalationRule",
        initialIndexes: [{ key: { category: 1, priority: 1 }, unique: true }],
        autoIndex: false,
    });

    // Missing compound index with autoIndex: false -> fail startup
    const escMissingCompoundDisabled = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [{ key: { issueId: 1 }, unique: true }],
        autoIndex: false,
    });

    await assert.rejects(
        () =>
            ensureEscalationWorkerIndexes({
                EscalationAttemptModel: attemptModel,
                WorkerLockModel: lockModel,
                IssueEscalationModel: escMissingCompoundDisabled,
                EscalationRuleModel: ruleModel,
            }),
        /IssueEscalation.*autoIndex is disabled/i
    );

    // autoIndex: true builds the compound and overdue sort indexes via createIndexes() at most once per model
    let escCreateCalls = 0;
    const escAutoBuild = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [{ key: { issueId: 1 }, unique: true }],
        autoIndex: true,
        onCreateIndexes: (indexes) => {
            escCreateCalls += 1;
            indexes.push(
                {
                    key: {
                        escalationStatus: 1,
                        manualReconciliationRequired: 1,
                        nextRetryAt: 1,
                        nextEscalationAt: 1,
                    },
                    unique: false,
                },
                {
                    key: { escalationStatus: 1, dueAt: 1, _id: 1 },
                    unique: false,
                }
            );
        },
    });

    const verified = await ensureEscalationWorkerIndexes({
        EscalationAttemptModel: attemptModel,
        WorkerLockModel: lockModel,
        IssueEscalationModel: escAutoBuild,
        EscalationRuleModel: ruleModel,
    });
    assert.equal(verified.verified, true);
    assert.equal(escCreateCalls, 1);
});

test("28. Manual delivery_unknown reconciliation completes committed sent attempts without resending and retries verified-unsent attempts once", async () => {
    // Path A: Operator confirmed Gmail delivered -> marked sent with escalationCommitted: false -> completes advance with 0 emails
    const envSent = setupScenario({
        escalationOverrides: { manualReconciliationRequired: true },
    });
    await envSent.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        gmailMessageId: "verified-gmail-msg-99",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        escalationCommitted: false,
    });
    envSent.IssueEscalationModel._rows[0].manualReconciliationRequired = false;

    let sentPathEmails = 0;
    await runAutomaticEscalationCycle({
        ...envSent,
        nowFn: () => new Date("2026-12-01T12:05:00.000Z"),
        sendEmailFn: async () => {
            sentPathEmails += 1;
            return { id: "should-not-resend" };
        },
    });

    assert.equal(sentPathEmails, 0);
    assert.equal(envSent.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(envSent.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(envSent.IssueEscalationModel._rows[0].escalationStatus, "escalated");

    // Path B: Operator confirmed Gmail did NOT deliver -> transitioned delivery_unknown to failed + nextRetryAt -> retries once
    const retryNow = new Date("2026-12-01T12:10:00.000Z");
    const envRetry = setupScenario({
        escalationOverrides: {
            manualReconciliationRequired: false,
            nextRetryAt: retryNow,
        },
    });
    await envRetry.EscalationAttemptModel.create({
        escalationId: "esc-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "failed",
        attemptCount: 1,
        nextRetryAt: retryNow,
        errorCode: "manual_requeue",
        escalationCommitted: false,
    });

    let retryPathEmails = 0;
    const retryCycle = await runAutomaticEscalationCycle({
        ...envRetry,
        nowFn: () => retryNow,
        sendEmailFn: async () => {
            retryPathEmails += 1;
            return { id: "manual-retry-sent" };
        },
    });

    assert.equal(retryCycle.escalated, 1);
    assert.equal(retryPathEmails, 1);
    assert.equal(envRetry.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(envRetry.EscalationAttemptModel._rows[0].attemptCount, 2);
    assert.equal(envRetry.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(envRetry.IssueEscalationModel._rows[0].currentLevel, 1);
});

const createMockRes = () => ({
    statusCode: 200,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(payload) {
        this.body = payload;
        return this;
    },
});

test("29. Issue and admin controllers synchronize IssueEscalation on update, resolution, and deletion", async (t) => {
    const userId = "507f1f77bcf86cd799439012";
    const issue1Id = "507f1f77bcf86cd799439011";
    const issue2Id = "507f1f77bcf86cd799439021";
    const issue3Id = "507f1f77bcf86cd799439031";
    const issue4Id = "507f1f77bcf86cd799439041";

    const escStore = createInMemoryCollection({ uniqueKeys: [["issueId"]] });
    const ruleStore = createInMemoryCollection();

    await ruleStore.create({
        _id: "rule-urgent-ctrl",
        category: "Water",
        priority: "Urgent",
        isActive: true,
        slaHours: 4,
        escalationLevels: [
            { level: 1, afterHours: 4, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 12, targetOfficeTypes: ["Municipal Officer"] },
        ],
    });

    const createdAt = new Date("2026-12-01T00:00:00.000Z");
    await escStore.create({
        _id: "esc-ctrl-1",
        issueId: issue1Id,
        ruleId: "rule-old-ctrl",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T08:00:00.000Z"),
        manualReconciliationRequired: false,
        escalationStatus: "active",
    });
    await escStore.create({
        _id: "esc-ctrl-2",
        issueId: issue2Id,
        ruleId: "rule-old-ctrl",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-02T00:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T13:00:00.000Z"),
        manualReconciliationRequired: true,
        escalationStatus: "escalated",
    });
    await escStore.create({
        _id: "esc-ctrl-3",
        issueId: issue3Id,
        ruleId: "rule-old-ctrl",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
        nextRetryAt: new Date("2026-12-01T09:00:00.000Z"),
        manualReconciliationRequired: false,
        escalationStatus: "overdue",
    });
    await escStore.create({
        _id: "esc-ctrl-4",
        issueId: issue4Id,
        ruleId: "rule-old-ctrl",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-02T00:00:00.000Z"),
        nextRetryAt: null,
        manualReconciliationRequired: true,
        escalationStatus: "escalated",
    });

    t.mock.method(IssueEscalation, "findOne", (q) => escStore.findOne(q));
    t.mock.method(IssueEscalation, "findOneAndUpdate", (f, u, o) =>
        escStore.findOneAndUpdate(f, u, o)
    );
    t.mock.method(IssueEscalation, "create", (d) => escStore.create(d));
    t.mock.method(EscalationRule, "findOne", (q) => ruleStore.findOne(q));
    t.mock.method(Notification, "create", async () => ({ _id: "notif-mock" }));

    const issue1Doc = {
        _id: issue1Id,
        title: "Water main break",
        description: "Flooding intersection",
        category: "Water",
        priority: "High",
        status: "In Progress",
        createdBy: userId,
        createdAt,
        history: [],
        upvotes: [],
        async save() {
            return this;
        },
        async populate() {
            return this;
        },
        toObject() {
            return { ...this };
        },
    };

    const issue2Doc = {
        _id: issue2Id,
        title: "Burst hydrant",
        status: "In Progress",
        createdBy: userId,
        history: [],
        async save() {
            return this;
        },
        async populate() {
            return this;
        },
    };

    t.mock.method(Issue, "findOne", async () => issue1Doc);
    t.mock.method(Issue, "findById", async (id) =>
        String(id) === issue2Id ? issue2Doc : issue1Doc
    );
    t.mock.method(Issue, "findOneAndDelete", async ({ _id }) => ({ _id }));
    t.mock.method(Issue, "findByIdAndDelete", async (id) => ({ _id: id }));

    // 1. PATCH /api/issues/:id priority mutation updates SLA rule and clears retry
    const resUpdate = createMockRes();
    await updateIssue(
        {
            params: { id: issue1Id },
            user: { _id: userId, role: "citizen" },
            body: { priority: "Urgent" },
        },
        resUpdate
    );
    assert.equal(resUpdate.statusCode, 200);
    assert.equal(resUpdate.body.success, true);
    const synced1 = escStore._rows.find((r) => r.issueId === issue1Id);
    assert.equal(synced1.ruleId, "rule-urgent-ctrl");
    assert.equal(synced1.nextRetryAt, null);

    // 2. PATCH /api/issues/:id/status -> Resolved clears nextEscalationAt/nextRetryAt
    const resStatus = createMockRes();
    await updateIssueStatus(
        {
            params: { id: issue1Id },
            user: { _id: userId, role: "admin" },
            body: { status: "Resolved" },
        },
        resStatus
    );
    assert.equal(resStatus.statusCode, 200);
    assert.equal(resStatus.body.success, true);
    assert.equal(synced1.escalationStatus, "resolved");
    assert.equal(synced1.nextEscalationAt, null);
    assert.equal(synced1.nextRetryAt, null);

    // 3. PATCH /api/admin/issues/:id/status -> Resolved clears timers & manualReconciliationRequired
    const resAdminStatus = createMockRes();
    await updateAdminIssueStatus(
        {
            params: { id: issue2Id },
            body: { status: "Resolved" },
        },
        resAdminStatus
    );
    assert.equal(resAdminStatus.statusCode, 200);
    assert.equal(resAdminStatus.body.success, true);
    const synced2 = escStore._rows.find((r) => r.issueId === issue2Id);
    assert.equal(synced2.escalationStatus, "resolved");
    assert.equal(synced2.nextEscalationAt, null);
    assert.equal(synced2.nextRetryAt, null);
    assert.equal(synced2.manualReconciliationRequired, false);

    // 4. DELETE /api/issues/:id & DELETE /api/admin/issues/:id cancel active escalations
    const resDelCitizen = createMockRes();
    await deleteIssue(
        { params: { id: issue3Id }, user: { _id: userId } },
        resDelCitizen
    );
    assert.equal(resDelCitizen.statusCode, 200);
    const synced3 = escStore._rows.find((r) => r.issueId === issue3Id);
    assert.equal(synced3.escalationStatus, "cancelled");
    assert.equal(synced3.nextEscalationAt, null);
    assert.equal(synced3.nextRetryAt, null);

    const resDelAdmin = createMockRes();
    await deleteAdminIssue({ params: { id: issue4Id } }, resDelAdmin);
    assert.equal(resDelAdmin.statusCode, 200);
    const synced4 = escStore._rows.find((r) => r.issueId === issue4Id);
    assert.equal(synced4.escalationStatus, "cancelled");
    assert.equal(synced4.nextEscalationAt, null);
    assert.equal(synced4.nextRetryAt, null);
    assert.equal(synced4.manualReconciliationRequired, false);
});

test("30. Concurrent category/priority change during representative lookup aborts safely without sending or reserving", async () => {
    const env = setupScenario();
    await env.EscalationRuleModel.create({
        _id: "rule-road-low",
        category: "Road",
        priority: "Low",
        isActive: true,
        slaHours: 48,
        escalationLevels: [
            { level: 1, afterHours: 48, targetOfficeTypes: ["Department Officer"] },
        ],
    });

    let emailCalls = 0;
    const now = new Date("2026-12-01T12:05:00.000Z");

    const result = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            lookupRepresentativesFn: async () => {
                // Concurrent PATCH /api/issues/:id updates category/priority and re-targets ruleId mid-lookup
                env.IssueModel._rows[0].category = "Road";
                env.IssueModel._rows[0].priority = "Low";
                await syncIssueEscalationOnMutation(env.IssueModel._rows[0], {
                    categoryChanged: true,
                    priorityChanged: true,
                    IssueEscalationModel: env.IssueEscalationModel,
                    EscalationRuleModel: env.EscalationRuleModel,
                    EscalationAttemptModel: env.EscalationAttemptModel,
                    now,
                });
                return env.lookupRepresentativesFn();
            },
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "must-never-send" };
            },
        }
    );

    assert.equal(result.outcome, "skipped_state_changed");
    assert.equal(emailCalls, 0);
    assert.equal(env.EscalationAttemptModel._rows.length, 0);
    assert.equal(env.IssueEscalationModel._rows[0].ruleId, "rule-road-low");
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
});

test("31. Category/priority change after attempt reservation and before sending deletes reservation and aborts cleanly", async () => {
    const env = setupScenario();
    await env.EscalationRuleModel.create({
        _id: "rule-road-low",
        category: "Road",
        priority: "Low",
        isActive: true,
        slaHours: 48,
        escalationLevels: [
            { level: 1, afterHours: 48, targetOfficeTypes: ["Department Officer"] },
        ],
    });

    const origAttemptCreate = env.EscalationAttemptModel.create.bind(
        env.EscalationAttemptModel
    );
    let mutatedAfterReserve = false;
    env.EscalationAttemptModel.create = async (doc) => {
        const created = await origAttemptCreate(doc);
        if (!mutatedAfterReserve) {
            mutatedAfterReserve = true;
            env.IssueModel._rows[0].category = "Road";
            env.IssueModel._rows[0].priority = "Low";
            env.IssueEscalationModel._rows[0].ruleId = "rule-road-low";
            env.IssueEscalationModel._rows[0].escalationStatus = "active";
        }
        return created;
    };

    let emailCalls = 0;
    const now = new Date("2026-12-01T12:05:00.000Z");
    const result = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "must-never-send-after-reserve" };
            },
        }
    );

    assert.equal(result.outcome, "skipped_state_changed");
    assert.equal(emailCalls, 0);
    assert.equal(env.EscalationAttemptModel._rows.length, 0);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
});

test("32. Stale sent-attempt reconciliation (direct and crash recovery) never advances a new rule and does not loop endlessly", async () => {
    const env = setupScenario();
    await env.EscalationRuleModel.create({
        _id: "rule-new",
        category: "Road",
        priority: "Low",
        isActive: true,
        slaHours: 24,
        escalationLevels: [
            { level: 1, afterHours: 24, targetOfficeTypes: ["Department Officer"] },
        ],
    });

    // Issue moved to Road/Low (rule-new), while an uncommitted sent attempt exists for rule-1
    env.IssueModel._rows[0].category = "Road";
    env.IssueModel._rows[0].priority = "Low";
    env.IssueEscalationModel._rows[0].ruleId = "rule-new";
    env.IssueEscalationModel._rows[0].currentLevel = 0;

    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        ruleId: "rule-1",
        escalationEpoch: 1,
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T12:02:00.000Z"),
        gmailMessageId: "old-rule-sent-1",
        escalationCommitted: false,
    });

    let emailsSent = 0;
    const cycle1 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-02T01:00:00.000Z"),
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "should-not-send" };
        },
    });

    assert.equal(emailsSent, 0);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 0);
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);
    assert.equal(env.IssueEscalationModel._rows[0].ruleId, "rule-new");

    // Subsequent cycle skips cleanly without re-sending or looping
    const cycle2 = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-02T02:00:00.000Z"),
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "still-must-not-send" };
        },
    });
    assert.equal(cycle2.checked, 0);
    assert.equal(emailsSent, 0);
    assert.equal(cycle1.escalated, 0);
});

test("33. Invalid, inactive, or misconfigured rules do not starve valid pending complaints", async () => {
    const env = setupScenario({
        issueOverrides: {
            _id: "issue-invalid",
            title: "Deactivated rule issue",
            category: "Sanitation",
            priority: "Low",
        },
        escalationOverrides: {
            _id: "esc-invalid",
            issueId: "issue-invalid",
            ruleId: "rule-inactive",
            nextEscalationAt: new Date("2026-12-01T10:00:00.000Z"),
        },
        ruleOverrides: {
            _id: "rule-inactive",
            category: "Sanitation",
            priority: "Low",
            isActive: false,
        },
    });

    // Misconfigured active rule (afterHours: 0 throws inside getNextEscalationLevel)
    await env.EscalationRuleModel.create({
        _id: "rule-bad-config",
        category: "Pothole",
        priority: "Medium",
        isActive: true,
        slaHours: 12,
        escalationLevels: [{ level: 1, afterHours: 0, targetOfficeTypes: ["Ward Councillor"] }],
    });
    await env.IssueModel.create({
        _id: "issue-bad-config",
        title: "Broken level config",
        category: "Pothole",
        priority: "Medium",
        status: "In Progress",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdAt: env.baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-bad-config",
        issueId: "issue-bad-config",
        ruleId: "rule-bad-config",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T11:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T11:00:00.000Z"),
        escalationStatus: "active",
    });

    // Valid issue queued AFTER the two broken ones
    await env.EscalationRuleModel.create({
        _id: "rule-valid",
        category: "Water",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [
            { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
        ],
    });
    await env.IssueModel.create({
        _id: "issue-valid",
        title: "Valid urgent leak",
        category: "Water",
        priority: "High",
        status: "In Progress",
        geoLocation: { type: "Point", coordinates: [77.3178, 28.4089] },
        createdAt: env.baseTime,
    });
    await env.IssueEscalationModel.create({
        _id: "esc-valid",
        issueId: "issue-valid",
        ruleId: "rule-valid",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-01T12:00:00.000Z"),
        escalationStatus: "active",
    });

    const cycleNow = new Date("2026-12-01T13:00:00.000Z");
    const sentTexts = [];
    const sendEmailFn = async ({ text }) => {
        sentTexts.push(text);
        return { id: `msg-${sentTexts.length}` };
    };

    // With maxRecords: 2, cycle 1 safely cancels esc-invalid & backs off esc-bad-config
    const c1 = await runAutomaticEscalationCycle({
        ...env,
        maxRecords: 2,
        nowFn: () => cycleNow,
        sendEmailFn,
    });
    assert.equal(c1.checked, 2);

    const invalidRow = env.IssueEscalationModel._rows.find((r) => r._id === "esc-invalid");
    const badConfigRow = env.IssueEscalationModel._rows.find((r) => r._id === "esc-bad-config");
    assert.equal(invalidRow.escalationStatus, "cancelled");
    assert.equal(invalidRow.statusReason, "no_matching_active_rule");
    assert.ok(badConfigRow.nextRetryAt instanceof Date);
    assert.ok(badConfigRow.nextRetryAt > cycleNow);

    // Cycle 2 immediately reaches esc-valid cleanly (maxRecords: 1) with zero starvation
    const c2 = await runAutomaticEscalationCycle({
        ...env,
        maxRecords: 1,
        nowFn: () => new Date("2026-12-01T13:01:00.000Z"),
        sendEmailFn,
    });
    assert.equal(c2.escalated, 1);
    assert.equal(sentTexts.length, 1);
    assert.match(sentTexts[0], /Valid urgent leak/);
});

test("34. MongoDB connection failure prevents false successful server startup", async (t) => {
    let listened = false;
    let workerStarted = false;

    const fakeApp = {
        listen() {
            listened = true;
            return { once() {} };
        },
    };

    await assert.rejects(
        () =>
            startServer({
                appInstance: fakeApp,
                connectToDbFn: async () => {
                    throw new Error("ECONNREFUSED MongoDB");
                },
                startWorkerFn: async () => {
                    workerStarted = true;
                    return { stop: async () => {} };
                },
                isWorkerDisabledFn: () => false,
                mongooseInstance: { connection: { readyState: 0, close: async () => {} } },
            }),
        /ECONNREFUSED MongoDB/
    );
    assert.equal(listened, false);
    assert.equal(workerStarted, false);

    // readyState !== 1 without throw must also abort safely
    await assert.rejects(
        () =>
            startServer({
                appInstance: fakeApp,
                connectToDbFn: async () => {},
                startWorkerFn: async () => {
                    workerStarted = true;
                    return { stop: async () => {} };
                },
                isWorkerDisabledFn: () => false,
                mongooseInstance: { connection: { readyState: 0, close: async () => {} } },
            }),
        /not ready/i
    );
    assert.equal(listened, false);
    assert.equal(workerStarted, false);

    // connectToDb itself rethrows errors rather than swallowing them
    t.mock.method(mongoose, "connect", async () => {
        throw new Error("Simulated Mongo connect failure");
    });
    await assert.rejects(() => connectToDb(), /Simulated Mongo connect failure/);
});

test("35. Worker index failure prevents startup when enabled and verifies TTL/sort/reconciliation/rule indexes", async () => {
    let listened = false;
    let dbClosed = false;

    const fakeApp = {
        listen() {
            listened = true;
            return { once() {} };
        },
    };

    await assert.rejects(
        () =>
            startServer({
                appInstance: fakeApp,
                connectToDbFn: async () => {},
                startWorkerFn: async () => {
                    throw new Error("Required index missing and autoIndex is disabled");
                },
                isWorkerDisabledFn: () => false,
                mongooseInstance: {
                    connection: {
                        readyState: 1,
                        close: async () => {
                            dbClosed = true;
                        },
                    },
                },
            }),
        /autoIndex is disabled/i
    );
    assert.equal(listened, false);
    assert.equal(dbClosed, true);

    // Verify WorkerLock TTL { expiresAt: 1 }, IssueEscalation overdue sort, EscalationAttempt reconciliation, and EscalationRule indexes
    const attemptMissingRecon = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [{ key: { escalationId: 1, level: 1 }, unique: true }],
        autoIndex: false,
    });
    const validLock = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [
            { key: { name: 1 }, unique: true },
            { key: { expiresAt: 1 }, unique: false, expireAfterSeconds: 0 },
        ],
        autoIndex: false,
    });
    const validEsc = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [
            { key: { issueId: 1 }, unique: true },
            {
                key: {
                    escalationStatus: 1,
                    manualReconciliationRequired: 1,
                    nextRetryAt: 1,
                    nextEscalationAt: 1,
                },
                unique: false,
            },
            { key: { escalationStatus: 1, dueAt: 1, _id: 1 }, unique: false },
        ],
        autoIndex: false,
    });
    const validRule = createMockIndexedModel({
        name: "EscalationRule",
        initialIndexes: [{ key: { category: 1, priority: 1 }, unique: true }],
        autoIndex: false,
    });

    await assert.rejects(
        () =>
            ensureEscalationWorkerIndexes({
                EscalationAttemptModel: attemptMissingRecon,
                WorkerLockModel: validLock,
                IssueEscalationModel: validEsc,
                EscalationRuleModel: validRule,
            }),
        /status: 1, escalationCommitted: 1/
    );
});

test("36. Explicitly disabled worker allows HTTP server startup without worker initialization", async () => {
    let listenedPort = null;
    let workerCalled = false;

    const fakeApp = {
        listen(port, cb) {
            listenedPort = port;
            cb?.();
            return { once() {}, off() {}, close(fn) { fn?.(); } };
        },
    };

    const result = await startServer({
        appInstance: fakeApp,
        port: 9123,
        connectToDbFn: async () => {},
        startWorkerFn: async () => {
            workerCalled = true;
            return { stop: async () => {} };
        },
        isWorkerDisabledFn: () => true,
        mongooseInstance: { connection: { readyState: 1, close: async () => {} } },
    });

    assert.equal(result.started, true);
    assert.equal(result.escalationWorker, null);
    assert.equal(listenedPort, 9123);
    assert.equal(workerCalled, false);
});

test("37. Distributed lock loss before reservation aborts safely without creating an attempt or sending email", async () => {
    const env = setupScenario();
    const now = new Date("2026-12-01T12:05:00.000Z");
    let lockLost = false;
    let emailCalls = 0;

    const result = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            isLockLostFn: () => lockLost,
            lookupRepresentativesFn: async () => {
                lockLost = true;
                return env.lookupRepresentativesFn();
            },
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "must-not-send-lock-lost" };
            },
        }
    );

    assert.equal(result.outcome, "skipped_lock_lost");
    assert.equal(emailCalls, 0);
    assert.equal(env.EscalationAttemptModel._rows.length, 0);
});

test("38. Distributed lock loss after reservation and before sending deletes own reserved attempt cleanly", async () => {
    const env = setupScenario();
    const now = new Date("2026-12-01T12:05:00.000Z");
    let lockLost = false;
    let emailCalls = 0;

    const origCreate = env.EscalationAttemptModel.create.bind(env.EscalationAttemptModel);
    env.EscalationAttemptModel.create = async (doc) => {
        const created = await origCreate(doc);
        lockLost = true;
        return created;
    };

    const result = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            isLockLostFn: () => lockLost,
            sendEmailFn: async () => {
                emailCalls += 1;
                return { id: "must-not-send-after-lock-loss" };
            },
        }
    );

    assert.equal(result.outcome, "skipped_lock_lost");
    assert.equal(emailCalls, 0);
    assert.equal(env.EscalationAttemptModel._rows.length, 0);
});

test("39. Attempt heartbeat DB failure marks still-owned attempt delivery_unknown and leaves foreign attempts untouched", async () => {
    // Subcase A: transient DB heartbeat error while worker still owns sending attempt -> delivery_unknown
    const envA = setupScenario();
    const origFindUpdateA = envA.EscalationAttemptModel.findOneAndUpdate.bind(
        envA.EscalationAttemptModel
    );
    let renewCountA = 0;
    envA.EscalationAttemptModel.findOneAndUpdate = async (filter, update, options) => {
        if (filter.status === "sending" && update.$set?.leaseExpiresAt) {
            renewCountA += 1;
            throw new Error("Transient MongoDB network error on heartbeat");
        }
        return origFindUpdateA(filter, update, options);
    };

    const nowA = new Date("2026-12-01T12:05:00.000Z");
    const resA = await processEscalationRecord(
        deepClone(envA.IssueEscalationModel._rows[0]),
        nowA,
        {
            ...envA,
            ownerId: "worker-A",
            attemptLeaseMs: 120,
            heartbeatIntervalMs: 15,
            sendTimeoutMs: 500,
            sendEmailFn: ({ signal }) =>
                new Promise((_, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                }),
        }
    );

    assert.ok(renewCountA >= 1);
    assert.equal(resA.outcome, "delivery_unknown");
    assert.equal(envA.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(envA.EscalationAttemptModel._rows[0].errorCode, "attempt_lease_lost");
    assert.equal(envA.EscalationAttemptModel._rows[0].ownerId, null);
    assert.equal(envA.EscalationAttemptModel._rows[0].leaseExpiresAt, null);
    assert.equal(envA.IssueEscalationModel._rows[0].manualReconciliationRequired, true);

    // Subcase B: heartbeat fails because another worker already took over -> foreign state left untouched
    const envB = setupScenario();
    const origFindUpdateB = envB.EscalationAttemptModel.findOneAndUpdate.bind(
        envB.EscalationAttemptModel
    );
    envB.EscalationAttemptModel.findOneAndUpdate = async (filter, update, options) => {
        if (filter.status === "sending" && update.$set?.leaseExpiresAt) {
            envB.EscalationAttemptModel._rows[0].ownerId = "worker-B";
            envB.EscalationAttemptModel._rows[0].status = "sent";
            return null;
        }
        return origFindUpdateB(filter, update, options);
    };

    const nowB = new Date("2026-12-01T12:05:00.000Z");
    const resB = await processEscalationRecord(
        deepClone(envB.IssueEscalationModel._rows[0]),
        nowB,
        {
            ...envB,
            ownerId: "worker-A",
            attemptLeaseMs: 120,
            heartbeatIntervalMs: 15,
            sendTimeoutMs: 500,
            sendEmailFn: ({ signal }) =>
                new Promise((_, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                }),
        }
    );

    assert.equal(resB.outcome, "skipped_attempt_lost_ownership");
    assert.equal(envB.EscalationAttemptModel._rows[0].ownerId, "worker-B");
    assert.equal(envB.EscalationAttemptModel._rows[0].status, "sent");
});

test("40. Old rule failed attempt retry delay does not stall new rule, while delivery_unknown stays paused", async () => {
    const env = setupScenario();
    await env.EscalationRuleModel.create({
        _id: "rule-new",
        category: "Road",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [
            { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
        ],
    });

    const cycleNow = new Date("2026-12-01T12:05:00.000Z");
    const futureRetry = new Date("2026-12-01T13:05:00.000Z");

    // Failed attempt from rule-1 has 60m future nextRetryAt
    await env.EscalationAttemptModel.create({
        _id: "attempt-old-fail",
        escalationId: "esc-1",
        ruleId: "rule-1",
        escalationEpoch: 1,
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "failed",
        attemptCount: 3,
        nextRetryAt: futureRetry,
    });
    env.IssueEscalationModel._rows[0].nextRetryAt = futureRetry;

    // Citizen fixes category from Water -> Road -> sync clears old delay & targets rule-new
    env.IssueModel._rows[0].category = "Road";
    await syncIssueEscalationOnMutation(env.IssueModel._rows[0], {
        categoryChanged: true,
        IssueEscalationModel: env.IssueEscalationModel,
        EscalationRuleModel: env.EscalationRuleModel,
        EscalationAttemptModel: env.EscalationAttemptModel,
        now: cycleNow,
    });

    let emailsSent = 0;
    const cycle = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => cycleNow,
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "new-rule-immediate-send" };
        },
    });

    assert.equal(cycle.escalated, 1);
    assert.equal(emailsSent, 1);
    // Preserved historical attempt doc (same _id, not deleted), reset count for new rule & marked sent
    assert.equal(env.EscalationAttemptModel._rows.length, 1);
    assert.equal(env.EscalationAttemptModel._rows[0]._id, "attempt-old-fail");
    assert.equal(env.EscalationAttemptModel._rows[0].ruleId, "rule-new");
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sent");
    assert.equal(env.EscalationAttemptModel._rows[0].attemptCount, 1);

    // Contrasting delivery_unknown case: must remain paused across category/priority change
    const envUnknown = setupScenario({
        escalationOverrides: { manualReconciliationRequired: true },
    });
    await envUnknown.EscalationRuleModel.create({
        _id: "rule-new-2",
        category: "Road",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [
            { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
        ],
    });
    await envUnknown.EscalationAttemptModel.create({
        escalationId: "esc-1",
        ruleId: "rule-1",
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "delivery_unknown",
    });
    envUnknown.IssueModel._rows[0].category = "Road";
    await syncIssueEscalationOnMutation(envUnknown.IssueModel._rows[0], {
        categoryChanged: true,
        IssueEscalationModel: envUnknown.IssueEscalationModel,
        EscalationRuleModel: envUnknown.EscalationRuleModel,
        EscalationAttemptModel: envUnknown.EscalationAttemptModel,
        now: cycleNow,
    });
    assert.equal(envUnknown.IssueEscalationModel._rows[0].manualReconciliationRequired, true);
    const unknownCycle = await runAutomaticEscalationCycle({
        ...envUnknown,
        nowFn: () => cycleNow,
        sendEmailFn: async () => {
            throw new Error("Should not resend delivery_unknown");
        },
    });
    assert.equal(unknownCycle.checked, 0);
});

test("41. Resolved -> In Progress reactivation preserves level/history, avoids post-resolve burst, and respects exhausted/missing rules", async () => {
    const created = new Date("2026-12-01T00:00:00.000Z");
    const env = setupScenario({
        issueOverrides: { createdAt: created, status: "Resolved" },
        ruleOverrides: {
            slaHours: 12,
            escalationLevels: [
                { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
                { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
                { level: 3, afterHours: 48, targetOfficeTypes: ["Municipal Officer"] },
            ],
        },
        escalationOverrides: {
            currentLevel: 1,
            escalationStatus: "resolved",
            dueAt: new Date("2026-12-01T12:00:00.000Z"),
            nextEscalationAt: null,
            resolvedAt: new Date("2026-12-01T18:00:00.000Z"), // 18h elapsed before resolve
            escalationEpoch: 1,
            history: [
                {
                    level: 1,
                    officeType: "Ward Councillor",
                    representativeId: "rep-1",
                    escalatedAt: new Date("2026-12-01T12:01:00.000Z"),
                    reason: "Level 1 already sent",
                    notificationStatus: "sent",
                },
            ],
        },
    });
    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        ruleId: "rule-1",
        escalationEpoch: 1,
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "sent",
        escalationCommitted: true,
    });

    // Reopen 14 days later -> remaining time for Level 2 is 24h - 18h = 6h (NO immediate burst!)
    const reopenAt = new Date("2026-12-15T18:00:00.000Z");
    env.IssueModel._rows[0].status = "In Progress";
    const reactivated = await reactivateIssueEscalation(env.IssueModel._rows[0], {
        IssueEscalationModel: env.IssueEscalationModel,
        EscalationRuleModel: env.EscalationRuleModel,
        EscalationAttemptModel: env.EscalationAttemptModel,
        previousStatus: "Resolved",
        now: reopenAt,
    });

    assert.equal(reactivated.escalationStatus, "escalated");
    assert.equal(reactivated.currentLevel, 1);
    assert.equal(reactivated.escalationEpoch, 2);
    assert.equal(reactivated.resolvedAt, null);
    assert.equal(new Date(reactivated.nextEscalationAt).toISOString(), "2026-12-16T00:00:00.000Z");
    assert.equal(reactivated.history.length, 2);
    assert.equal(reactivated.history[0].notificationStatus, "sent");

    // Immediately after reopen -> nothing triggers prematurely
    let emailsSent = 0;
    const earlyCycle = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-15T19:00:00.000Z"),
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "too-early" };
        },
    });
    assert.equal(earlyCycle.checked, 0);
    assert.equal(emailsSent, 0);

    // At 6h after reopen (Dec 16 00:05) -> Level 2 sends ONCE, and Level 3 schedules 24h later (Dec 17 00:00), not immediately
    const level2Cycle = await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-16T00:05:00.000Z"),
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "level-2-sent" };
        },
    });
    assert.equal(level2Cycle.escalated, 1);
    assert.equal(emailsSent, 1);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 2);
    assert.equal(
        new Date(env.IssueEscalationModel._rows[0].nextEscalationAt).toISOString(),
        "2026-12-17T00:00:00.000Z"
    );

    // Reopening an already-exhausted escalation keeps it exhausted
    const exhaustedEnv = setupScenario({
        issueOverrides: { status: "In Progress" },
        escalationOverrides: { escalationStatus: "exhausted", currentLevel: 2, nextEscalationAt: null },
    });
    const exhaustedRes = await reactivateIssueEscalation(exhaustedEnv.IssueModel._rows[0], {
        IssueEscalationModel: exhaustedEnv.IssueEscalationModel,
        EscalationRuleModel: exhaustedEnv.EscalationRuleModel,
        EscalationAttemptModel: exhaustedEnv.EscalationAttemptModel,
        now: reopenAt,
    });
    assert.equal(exhaustedRes.escalationStatus, "exhausted");
});

test("42. Resolved -> Reported reactivation via updateIssueStatus and admin updateIssue, plus rollback on sync failure", async (t) => {
    const adminId = "507f1f77bcf86cd799439051";
    const issueAId = "507f1f77bcf86cd799439052";
    const issueBId = "507f1f77bcf86cd799439053";

    const escStore = createInMemoryCollection({
        uniqueKeys: [["issueId"]],
        defaults: { currentLevel: 0, escalationEpoch: 1, history: [] },
    });
    const ruleStore = createInMemoryCollection();

    await ruleStore.create({
        _id: "rule-reopen",
        category: "Water",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [{ level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] }],
    });

    await escStore.create({
        _id: "esc-ra",
        issueId: issueAId,
        ruleId: "rule-reopen",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: null,
        escalationStatus: "resolved",
        resolvedAt: new Date("2026-12-01T06:00:00.000Z"),
        escalationEpoch: 1,
        history: [],
    });
    await escStore.create({
        _id: "esc-rb",
        issueId: issueBId,
        ruleId: "rule-reopen",
        currentLevel: 0,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: null,
        escalationStatus: "resolved",
        resolvedAt: new Date("2026-12-01T06:00:00.000Z"),
        escalationEpoch: 1,
        history: [],
    });

    t.mock.method(IssueEscalation, "findOne", (q) => escStore.findOne(q));
    t.mock.method(IssueEscalation, "findOneAndUpdate", (f, u, o) =>
        escStore.findOneAndUpdate(f, u, o)
    );
    t.mock.method(EscalationRule, "findOne", (q) => ruleStore.findOne(q));
    t.mock.method(Notification, "create", async () => ({ _id: "notif-reopen" }));

    const docA = {
        _id: issueAId,
        title: "Resolved leak",
        description: "desc",
        category: "Water",
        priority: "High",
        status: "Resolved",
        createdBy: adminId,
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        history: [{ status: "Resolved", changedAt: new Date("2026-12-01T06:00:00.000Z") }],
        upvotes: [],
        async save() {
            return this;
        },
        toObject() {
            return { ...this };
        },
    };
    const docB = {
        _id: issueBId,
        title: "Admin reopen leak",
        description: "desc",
        category: "Water",
        priority: "High",
        status: "Resolved",
        createdBy: adminId,
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        history: [{ status: "Resolved", changedAt: new Date("2026-12-01T06:00:00.000Z") }],
        upvotes: [],
        async save() {
            return this;
        },
        async populate() {
            return this;
        },
        toObject() {
            return { ...this };
        },
    };

    t.mock.method(Issue, "findById", async (id) =>
        String(id) === issueAId ? docA : docB
    );
    t.mock.method(Issue, "findOne", async () => docB);

    // 1. Reopen Resolved -> Reported via PATCH /api/issues/:id/status
    const res1 = createMockRes();
    await updateIssueStatus(
        {
            params: { id: issueAId },
            user: { _id: adminId, role: "admin" },
            body: { status: "Reported" },
        },
        res1
    );
    assert.equal(res1.statusCode, 200);
    const escA = escStore._rows.find((r) => r.issueId === issueAId);
    assert.equal(escA.escalationStatus, "active");
    assert.equal(escA.escalationEpoch, 2);
    assert.ok(escA.nextEscalationAt instanceof Date);

    // 2. Reopen Resolved -> Reported via admin PATCH /api/issues/:id (updateIssue)
    const res2 = createMockRes();
    await updateIssue(
        {
            params: { id: issueBId },
            user: { _id: adminId, role: "admin" },
            body: { status: "Reported" },
        },
        res2
    );
    assert.equal(res2.statusCode, 200);
    const escB = escStore._rows.find((r) => r.issueId === issueBId);
    assert.equal(escB.escalationStatus, "active");
    assert.equal(escB.escalationEpoch, 2);

    // 3. Failed escalation sync reverts Issue.status and returns 500 rather than silent desync
    t.mock.method(IssueEscalation, "findOneAndUpdate", async () => {
        throw new Error("Simulated escalation sync outage");
    });
    const resErr = createMockRes();
    await updateAdminIssueStatus(
        { params: { id: issueAId }, body: { status: "Resolved" } },
        resErr
    );
    assert.equal(resErr.statusCode, 500);
    assert.equal(docA.status, "Reported");
});

test("43. Pre-resolution stale attempt cannot advance reopened escalation and preserves delivery_unknown pause", async () => {
    const reopenTime = new Date("2026-12-10T12:00:00.000Z");
    const env = setupScenario({
        issueOverrides: { status: "Resolved" },
        escalationOverrides: {
            currentLevel: 1,
            escalationStatus: "resolved",
            resolvedAt: new Date("2026-12-01T18:00:00.000Z"),
            nextEscalationAt: null,
            escalationEpoch: 1,
        },
    });

    // Uncommitted pre-resolution level-2 sent attempt (epoch 1)
    await env.EscalationAttemptModel.create({
        escalationId: "esc-1",
        ruleId: "rule-1",
        escalationEpoch: 1,
        issueId: "issue-1",
        level: 2,
        officeType: "Municipal Officer",
        representativeId: "rep-2",
        recipientEmail: "muni@example.gov.in",
        status: "sent",
        sentAt: new Date("2026-12-01T17:59:00.000Z"),
        gmailMessageId: "pre-resolve-level-2",
        escalationCommitted: false,
    });

    env.IssueModel._rows[0].status = "In Progress";
    const reactivated = await reactivateIssueEscalation(env.IssueModel._rows[0], {
        IssueEscalationModel: env.IssueEscalationModel,
        EscalationRuleModel: env.EscalationRuleModel,
        EscalationAttemptModel: env.EscalationAttemptModel,
        previousStatus: "Resolved",
        now: reopenTime,
    });
    assert.equal(reactivated.escalationEpoch, 2);
    assert.equal(reactivated.currentLevel, 1);

    let emailsSent = 0;
    await runAutomaticEscalationCycle({
        ...env,
        nowFn: () => new Date("2026-12-10T12:05:00.000Z"),
        sendEmailFn: async () => {
            emailsSent += 1;
            return { id: "must-not-resend" };
        },
    });

    assert.equal(emailsSent, 0);
    assert.equal(env.EscalationAttemptModel._rows[0].escalationCommitted, true);
    assert.equal(env.IssueEscalationModel._rows[0].currentLevel, 1);
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);

    // Unresolved delivery_unknown preserves manualReconciliationRequired on reopen
    const envUnknown = setupScenario({
        issueOverrides: { status: "In Progress" },
        escalationOverrides: {
            currentLevel: 0,
            escalationStatus: "resolved",
            manualReconciliationRequired: false,
            resolvedAt: new Date("2026-12-01T12:10:00.000Z"),
        },
    });
    await envUnknown.EscalationAttemptModel.create({
        escalationId: "esc-1",
        ruleId: "rule-1",
        escalationEpoch: 1,
        issueId: "issue-1",
        level: 1,
        officeType: "Ward Councillor",
        representativeId: "rep-1",
        recipientEmail: "ward@example.gov.in",
        status: "delivery_unknown",
    });
    const reopenedUnknown = await reactivateIssueEscalation(envUnknown.IssueModel._rows[0], {
        IssueEscalationModel: envUnknown.IssueEscalationModel,
        EscalationRuleModel: envUnknown.EscalationRuleModel,
        EscalationAttemptModel: envUnknown.EscalationAttemptModel,
        now: reopenTime,
    });
    assert.equal(reopenedUnknown.manualReconciliationRequired, true);
});

test("44. sendEmail classifies HTTP 408 and 5xx as deliveryOutcomeUnknown while keeping 401/403 retryable", async () => {
    // HTTP 408 -> deliveryOutcomeUnknown: true, gmail_request_timeout
    await assert.rejects(
        () =>
            sendEmail({
                to: "official@example.gov.in",
                subject: "SLA Escalation",
                text: "Body",
                gmailApi: {
                    users: {
                        messages: {
                            send: async () => {
                                const err = new Error("Request Timeout");
                                err.response = { status: 408 };
                                throw err;
                            },
                        },
                    },
                },
            }),
        (err) => err.code === "gmail_request_timeout" && err.deliveryOutcomeUnknown === true
    );

    // HTTP 401 -> oauth_authorization_failed, deliveryOutcomeUnknown: false
    await assert.rejects(
        () =>
            sendEmail({
                to: "official@example.gov.in",
                subject: "SLA Escalation",
                text: "Body",
                gmailApi: {
                    users: {
                        messages: {
                            send: async () => {
                                const err = new Error("invalid_grant");
                                err.response = { status: 401, data: { error: "invalid_grant" } };
                                throw err;
                            },
                        },
                    },
                },
            }),
        (err) => err.code === "oauth_authorization_failed" && err.deliveryOutcomeUnknown === false
    );

    // HTTP 403 -> gmail_api_forbidden, deliveryOutcomeUnknown: false
    await assert.rejects(
        () =>
            sendEmail({
                to: "official@example.gov.in",
                subject: "SLA Escalation",
                text: "Body",
                gmailApi: {
                    users: {
                        messages: {
                            send: async () => {
                                const err = new Error("Forbidden");
                                err.response = { status: 403 };
                                throw err;
                            },
                        },
                    },
                },
            }),
        (err) => err.code === "gmail_api_forbidden" && err.deliveryOutcomeUnknown === false
    );
});

test("45. Late Gmail response resolving after timeout logs message ID safely without changing delivery_unknown", async (t) => {
    const warnMessages = [];
    t.mock.method(console, "warn", (...args) => warnMessages.push(args.join(" ")));

    const env = setupScenario();
    const now = new Date("2026-12-01T12:05:00.000Z");

    let resolveLateSend;
    const res = await processEscalationRecord(
        deepClone(env.IssueEscalationModel._rows[0]),
        now,
        {
            ...env,
            nowFn: () => now,
            sendTimeoutMs: 20,
            attemptLeaseMs: 500,
            heartbeatIntervalMs: 1000,
            sendEmailFn: () =>
                new Promise((resolve) => {
                    resolveLateSend = () => resolve({ id: "late-gmail-id-789" });
                }),
        }
    );

    assert.equal(res.outcome, "delivery_unknown");
    resolveLateSend();
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
    assert.equal(env.IssueEscalationModel._rows[0].manualReconciliationRequired, true);
    assert.ok(
        warnMessages.some((msg) => msg.includes("late-gmail-id-789") && msg.includes("delivery_unknown")),
        `Expected diagnostic late Gmail warning log, got: ${JSON.stringify(warnMessages)}`
    );

    // Real sendEmail() when response resolves right after request signal aborted
    const ac = new AbortController();
    await assert.rejects(
        () =>
            sendEmail({
                to: "official@example.gov.in",
                subject: "SLA Escalation",
                text: "Body",
                signal: ac.signal,
                gmailApi: {
                    users: {
                        messages: {
                            send: async () => {
                                ac.abort(new Error("aborted"));
                                return { data: { id: "late-aborted-direct-456" } };
                            },
                        },
                    },
                },
            }),
        (err) =>
            err.code === "gmail_request_timeout" &&
            err.deliveryOutcomeUnknown === true &&
            err.lateMessageId === "late-aborted-direct-456"
    );
});

test("46. Category changed to missing rule cancels safely and later correction reactivates without reviving deleted issues", async () => {
    const baseTime = new Date("2026-12-01T00:00:00.000Z");
    const EscalationRuleModel = createInMemoryCollection({ uniqueKeys: [["category", "priority"]] });
    const IssueEscalationModel = createInMemoryCollection({ uniqueKeys: [["issueId"]] });
    const EscalationAttemptModel = createInMemoryCollection({ uniqueKeys: [["escalationId", "level"]] });

    await EscalationRuleModel.create({
        _id: "rule-road-high",
        category: "Road",
        priority: "High",
        isActive: true,
        slaHours: 12,
        escalationLevels: [
            { level: 1, afterHours: 12, targetOfficeTypes: ["Ward Councillor"] },
            { level: 2, afterHours: 24, targetOfficeTypes: ["Municipal Officer"] },
        ],
    });

    await IssueEscalationModel.create({
        _id: "esc-recover",
        issueId: "issue-recover",
        ruleId: "rule-road-high",
        currentLevel: 1,
        dueAt: new Date("2026-12-01T12:00:00.000Z"),
        nextEscalationAt: new Date("2026-12-02T00:00:00.000Z"),
        escalationStatus: "escalated",
        escalationEpoch: 1,
        history: [{ level: 1, notificationStatus: "sent", reason: "Level 1 sent" }],
    });

    // Step 1: category changes to Garbage (no matching active rule) -> safely cancelled with statusReason
    const cancelledDoc = await syncIssueEscalationOnMutation(
        { _id: "issue-recover", category: "Garbage", priority: "High", status: "In Progress", createdAt: baseTime },
        {
            categoryChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            EscalationAttemptModel,
            now: new Date("2026-12-01T14:00:00.000Z"),
        }
    );
    assert.equal(cancelledDoc.escalationStatus, "cancelled");
    assert.equal(cancelledDoc.statusReason, "no_matching_active_rule");
    assert.equal(cancelledDoc.currentLevel, 1);

    // Step 2: category corrected back to Road -> safely reactivates preserving currentLevel & history
    const reactivated = await syncIssueEscalationOnMutation(
        { _id: "issue-recover", category: "Road", priority: "High", status: "In Progress", createdAt: baseTime },
        {
            categoryChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            EscalationAttemptModel,
            now: new Date("2026-12-01T15:00:00.000Z"),
        }
    );
    assert.equal(reactivated.escalationStatus, "escalated");
    assert.equal(reactivated.statusReason, null);
    assert.equal(reactivated.currentLevel, 1);
    assert.equal(reactivated.escalationEpoch, 2);
    assert.equal(new Date(reactivated.nextEscalationAt).toISOString(), "2026-12-02T00:00:00.000Z");

    // Step 3: issue deleted (statusReason: "issue_deleted") must NEVER reactivate on category update
    await cancelIssueEscalation("issue-recover", { IssueEscalationModel, statusReason: "issue_deleted" });
    const stayCancelled = await syncIssueEscalationOnMutation(
        { _id: "issue-recover", category: "Road", priority: "High", status: "In Progress", createdAt: baseTime },
        {
            categoryChanged: true,
            IssueEscalationModel,
            EscalationRuleModel,
            EscalationAttemptModel,
            now: new Date("2026-12-01T16:00:00.000Z"),
        }
    );
    assert.equal(stayCancelled.escalationStatus, "cancelled");
});

test("47. Bounded shutdown grace exits cleanly on hung Gmail request without falsely marking sending as failed", async () => {
    const env = setupScenario();
    let sendStartedResolve;
    const sendStarted = new Promise((resolve) => {
        sendStartedResolve = resolve;
    });

    const worker = await startAutomaticEscalationWorker({
        ...env,
        intervalMs: 60_000,
        runOnStart: true,
        shutdownGraceMs: 25,
        sendTimeoutMs: 120,
        attemptLeaseMs: 250,
        sendEmailFn: ({ signal }) =>
            new Promise((_, reject) => {
                sendStartedResolve();
                signal?.addEventListener?.("abort", () => reject(signal.reason), { once: true });
            }),
    });

    await sendStarted;
    let exitedWith = null;
    let serverClosed = false;
    let dbClosed = false;

    const shutdown = createShutdownHandler({
        getState: () => ({
            escalationWorker: worker,
            server: {
                close(cb) {
                    serverClosed = true;
                    cb?.();
                },
            },
        }),
        mongooseInstance: {
            connection: {
                readyState: 1,
                close: async () => {
                    dbClosed = true;
                },
            },
        },
        exitFn: (code) => {
            exitedWith = code;
        },
        workerGraceMs: 25,
        shutdownGraceMs: 250,
    });

    await shutdown("SIGTERM");

    assert.equal(exitedWith, 0);
    assert.equal(serverClosed, true);
    assert.equal(dbClosed, true);
    assert.equal(env.EscalationAttemptModel._rows[0].status, "sending");
    assert.notEqual(env.EscalationAttemptModel._rows[0].status, "failed");

    // Allow short test sendTimeout timer to settle cleanly (transitions to delivery_unknown, never failed)
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(env.EscalationAttemptModel._rows[0].status, "delivery_unknown");
});
