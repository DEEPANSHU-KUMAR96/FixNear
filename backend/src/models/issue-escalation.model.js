
import mongoose from "mongoose";

const escalationHistorySchema = new mongoose.Schema(
    {
        level: {
            type: Number,
            required: true,
            min: 0,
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
            default: null,
        },

        escalatedAt: {
            type: Date,
            default: Date.now,
        },

        reason: {
            type: String,
            trim: true,
            maxlength: 500,
        },

        notificationStatus: {
            type: String,
            enum: ["pending", "sent", "failed"],
            default: "pending",
        },
    },
    { _id: false }
);

const issueEscalationSchema = new mongoose.Schema(
    {
        issueId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Issue",
            required: true,
            unique: true,
        },

        ruleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "EscalationRule",
            required: true,
        },

        currentLevel: {
            type: Number,
            default: 0,
            min: 0,
        },

        dueAt: {
            type: Date,
            required: true,
        },

        nextEscalationAt: {
            type: Date,
            default: null,
        },

        assignedRepresentative: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Representative",
            default: null,
        },

        escalationStatus: {
            type: String,
            enum: [
                "active",
                "overdue",
                "escalated",
                "resolved",
                "exhausted",
                "cancelled",
            ],
            default: "active",
        },

        history: {
            type: [escalationHistorySchema],
            default: [],
        },

        lastEscalatedAt: {
            type: Date,
            default: null,
        },

        nextRetryAt: {
            type: Date,
            default: null,
        },

        manualReconciliationRequired: {
            type: Boolean,
            default: false,
        },

        resolvedAt: {
            type: Date,
            default: null,
        },

        escalationEpoch: {
            type: Number,
            default: 1,
            min: 1,
        },

        scheduleAnchorAt: {
            type: Date,
            default: null,
        },

        statusReason: {
            type: String,
            trim: true,
            maxlength: 500,
            default: null,
        },
    },
    { timestamps: true }
);

issueEscalationSchema.index(
    { escalationStatus: 1, nextEscalationAt: 1 }
);
issueEscalationSchema.index(
    { escalationStatus: 1, dueAt: 1, _id: 1 }
);
issueEscalationSchema.index(
    {
        escalationStatus: 1,
        manualReconciliationRequired: 1,
        nextRetryAt: 1,
        nextEscalationAt: 1,
    }
);

const IssueEscalation = mongoose.model(
    "IssueEscalation",
    issueEscalationSchema
);

export default IssueEscalation;
