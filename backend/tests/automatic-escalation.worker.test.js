import test from "node:test";
import assert from "node:assert/strict";
import {
    processEscalationRecord,
    runAutomaticEscalationCycle,
} from "../src/workers/automatic-escalation.worker.js";

const deepClone = (obj) => structuredClone(obj);

const matchesCondition = (value, cond) => {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, target] of Object.entries(cond)) {
            if (op === "$in") {
                if (!target.map(String).includes(String(value))) return false;
            } else if (op === "$nin") {
                if (target.map(String).includes(String(value))) return false;
            } else if (op === "$ne") {
                if (value === target) return false;
            } else if (op === "$gt") {
                if (value == null) return false;
                if (target instanceof Date || value instanceof Date) {
                    if (!(new Date(value) > new Date(target))) return false;
                } else if (!(value > target)) {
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

const createInMemoryCollection = ({ uniqueKeys = [], defaults = {} } = {}) => {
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
    assert.equal(res2.checked, 1);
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
