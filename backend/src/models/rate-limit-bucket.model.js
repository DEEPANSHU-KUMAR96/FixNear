import mongoose from "mongoose";

const rateLimitBucketSchema = new mongoose.Schema(
    {
        key: { type: String, required: true },
        bucketStart: { type: Date, required: true },
        count: { type: Number, required: true, default: 0 },
        expiresAt: { type: Date, required: true },
    },
    { versionKey: false }
);

rateLimitBucketSchema.index({ key: 1, bucketStart: 1 }, { unique: true });
rateLimitBucketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RateLimitBucket = mongoose.model("RateLimitBucket", rateLimitBucketSchema);

export default RateLimitBucket;
