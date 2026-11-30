import mongoose from "mongoose";

const issueShareSchema = new mongoose.Schema(
    {
        tokenHash: { type: String, required: true, unique: true, select: false },
        issueId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Issue",
            required: true,
            index: true,
        },
        representativeId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Representative",
            required: true,
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        consentedFields: [{ type: String, required: true }],
        sharedSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
        expiresAt: { type: Date, required: true },
        revokedAt: { type: Date, default: null },
    },
    { timestamps: true }
);

issueShareSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const IssueShare = mongoose.model("IssueShare", issueShareSchema);

export default IssueShare;
