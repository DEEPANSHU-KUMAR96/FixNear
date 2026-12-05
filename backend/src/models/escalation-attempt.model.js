import mongoose from "mongoose";

const escalationAttemptSchema = new mongoose.Schema(
    {
        escalationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "IssueEscalation",
            required: true,
        },
        ruleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "EscalationRule",
            default: null,
        },
        escalationEpoch: {
            type: Number,
            default: 1,
            min: 1,
        },
        issueId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Issue",
            required: true,
        },
        level: {
            type: Number,
            required: true,
            min: 1,
        },
        officeType: {
            type: String,
            enum: [
                "Ward Councillor",
                "MLA",
                "MP",
                "Municipal Officer",
                "Department Officer",
            ],
            default: null,
        },
        representativeId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Representative",
            required: true,
        },
        recipientEmail: {
            type: String,
            required: true,
            trim: true,
            maxlength: 320,
        },
        status: {
            type: String,
            enum: ["reserved", "sending", "sent", "failed", "delivery_unknown"],
            required: true,
            default: "reserved",
            index: true,
        },
        ownerId: {
            type: String,
            trim: true,
            maxlength: 160,
            default: null,
        },
        leaseExpiresAt: {
            type: Date,
            default: null,
        },
        reservedAt: {
            type: Date,
            required: true,
            default: Date.now,
        },
        sendingStartedAt: {
            type: Date,
            default: null,
        },
        sentAt: {
            type: Date,
            default: null,
        },
        gmailMessageId: {
            type: String,
            trim: true,
            maxlength: 200,
            default: null,
        },
        errorCode: {
            type: String,
            trim: true,
            maxlength: 100,
            default: null,
        },
        errorMessage: {
            type: String,
            trim: true,
            maxlength: 500,
            default: null,
        },
        attemptCount: {
            type: Number,
            default: 1,
            min: 1,
        },
        nextRetryAt: {
            type: Date,
            default: null,
        },
        escalationCommitted: {
            type: Boolean,
            default: false,
        },
        committedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

escalationAttemptSchema.index(
    { escalationId: 1, level: 1 },
    { unique: true, name: "unique_escalation_attempt_level" }
);
escalationAttemptSchema.index({ status: 1, escalationCommitted: 1 });
escalationAttemptSchema.index({ status: 1, nextRetryAt: 1 });

const EscalationAttempt = mongoose.model(
    "EscalationAttempt",
    escalationAttemptSchema
);

export default EscalationAttempt;
