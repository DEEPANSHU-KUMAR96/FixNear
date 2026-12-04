import test from "node:test";
import assert from "node:assert/strict";
import {
    ensureEscalationWorkerIndexes,
    processEscalationRecord,
    reconcileSentAttempt,
    runAutomaticEscalationCycle,
    startAutomaticEscalationWorker,
} from "../src/workers/automatic-escalation.worker.js";
import {
    cancelIssueEscalation,
    resolveIssueEscalation,
    syncIssueEscalationOnMutation,
} from "../src/services/escalation-sla.service.js";
import Issue from "../src/models/issue.model.js";
import IssueEscalation from "../src/models/issue-escalation.model.js";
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

const createInMemoryCollection = ({ uniqueKeys = [], indexKeys = [], defaults = {} } = {}) => {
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
        indexKeys: [[
            "escalationStatus",
            "manualReconciliationRequired",
            "nextRetryAt",
            "nextEscalationAt",
        ]],
        defaults: { currentLevel: 0, history: [], escalationStatus: "active", assignedRepresentative: null },
    });
    const EscalationRuleModel = createInMemoryCollection();
    const EscalationAttemptModel = createInMemoryCollection({
        uniqueKeys: [["escalationId", "level"]],
        defaults: { attemptCount: 1, escalationCommitted: false },
    });
    const WorkerLockModel = createInMemoryCollection({ uniqueKeys: [["name"]] });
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
        initialIndexes: [{ key: { name: 1 }, unique: true }],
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
        ],
    });

    // Case A: autoIndex disabled & unique compound index missing on EscalationAttempt
    let createAttempted = false;
    const missingAttemptDisabled = createMockIndexedModel({
        name: "EscalationAttempt",
        initialIndexes: [{ key: { escalationId: 1, level: 1 }, unique: false }],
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
        initialIndexes: [{ key: { escalationId: 1, level: 1 }, unique: true }],
    });

    await assert.rejects(
        () =>
            ensureEscalationWorkerIndexes({
                EscalationAttemptModel: validAttemptModel,
                WorkerLockModel: brokenLockModel,
                IssueEscalationModel: validEscalationModel,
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
        ],
        autoIndex: false,
    });
    const lockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [{ key: { _id: 1 } }, { key: { name: 1 }, unique: true }],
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
        ],
        autoIndex: false,
    });

    const worker = await startAutomaticEscalationWorker({
        intervalMs: 60_000,
        EscalationAttemptModel: attemptModel,
        WorkerLockModel: lockModel,
        IssueEscalationModel: issueEscalationModel,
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
        initialIndexes: [{ key: { escalationId: 1, level: 1 }, unique: true }],
        autoIndex: false,
    });
    const lockModel = createMockIndexedModel({
        name: "WorkerLock",
        initialIndexes: [{ key: { name: 1 }, unique: true }],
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
            }),
        /IssueEscalation.*autoIndex is disabled/i
    );

    // autoIndex: true builds the compound index via createIndexes() at most once per model
    let escCreateCalls = 0;
    const escAutoBuild = createMockIndexedModel({
        name: "IssueEscalation",
        initialIndexes: [{ key: { issueId: 1 }, unique: true }],
        autoIndex: true,
        onCreateIndexes: (indexes) => {
            escCreateCalls += 1;
            indexes.push({
                key: {
                    escalationStatus: 1,
                    manualReconciliationRequired: 1,
                    nextRetryAt: 1,
                    nextEscalationAt: 1,
                },
                unique: false,
            });
        },
    });

    const verified = await ensureEscalationWorkerIndexes({
        EscalationAttemptModel: attemptModel,
        WorkerLockModel: lockModel,
        IssueEscalationModel: escAutoBuild,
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
