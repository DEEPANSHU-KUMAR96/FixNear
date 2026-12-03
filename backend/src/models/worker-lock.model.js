import mongoose from "mongoose";

const workerLockSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            maxlength: 120,
        },
        ownerId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 160,
        },
        lockedUntil: {
            type: Date,
            required: true,
        },
        expiresAt: {
            type: Date,
            required: true,
        },
    },
    { timestamps: true, versionKey: false }
);

workerLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const WorkerLock = mongoose.model("WorkerLock", workerLockSchema);

export default WorkerLock;
