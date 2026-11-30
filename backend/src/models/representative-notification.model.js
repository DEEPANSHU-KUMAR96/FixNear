import mongoose from "mongoose";

const representativeNotificationSchema = new mongoose.Schema(
    {
        issueId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Issue",
            required: true,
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
        channel: {
            type: String,
            enum: ["email", "whatsapp"],
            required: true,
        },
        deliveryStatus: {
            type: String,
            enum: ["pending", "sent", "failed", "link_generated"],
            required: true,
        },
        responseStatus: {
            type: String,
            enum: ["none", "acknowledged", "action_reported", "resolution_verified"],
            default: "none",
            index: true,
        },
        responseUpdatedAt: { type: Date, default: null },
        responseUpdatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
        },
        recipientAddress: { type: String, required: true, trim: true, maxlength: 320 },
        consentedFields: [{ type: String, required: true }],
        sharedSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
        gmailMessageId: { type: String, trim: true, maxlength: 200 },
        errorCode: { type: String, trim: true, maxlength: 100 },
        linkGeneratedAt: { type: Date, default: null },
        shareId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "IssueShare",
            default: null,
        },
    },
    { timestamps: true }
);

representativeNotificationSchema.index(
    { issueId: 1, representativeId: 1, channel: 1 },
    { unique: true, name: "unique_issue_representative_channel" }
);
representativeNotificationSchema.index({ createdBy: 1, createdAt: -1 });

const RepresentativeNotification = mongoose.model(
    "RepresentativeNotification",
    representativeNotificationSchema
);

export default RepresentativeNotification;
