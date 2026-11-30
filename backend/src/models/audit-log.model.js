import mongoose from "mongoose";

const auditLogSchema = new mongoose.Schema(
    {
        actorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        action: { type: String, required: true, trim: true, maxlength: 100 },
        entityType: {
            type: String,
            enum: ["Representative", "Jurisdiction", "RepresentativeNotification"],
            required: true,
        },
        entityId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
        outcome: {
            type: String,
            enum: ["started", "succeeded", "failed"],
            default: "started",
        },
        details: { type: mongoose.Schema.Types.Mixed, default: {} },
        errorCode: { type: String, trim: true, maxlength: 80 },
    },
    { timestamps: true }
);

auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

const AuditLog = mongoose.model("AuditLog", auditLogSchema);

export default AuditLog;
