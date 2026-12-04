import RateLimitBucket from "../models/rate-limit-bucket.model.js";

export const rateLimitByUser = ({ limit, windowMs, scope }) =>
    async (req, res, next) => {
        if (!req.user?._id) {
            return res.status(401).json({
                success: false,
                message: "Authentication is required",
            });
        }

        const now = Date.now();
        const bucketStart = new Date(Math.floor(now / windowMs) * windowMs);
        const expiresAt = new Date(bucketStart.getTime() + windowMs * 2);
        const filter = {
            key: `${scope}:${req.user._id}`,
            bucketStart,
        };
        let bucket;

        try {
            bucket = await RateLimitBucket.findOneAndUpdate(
                filter,
                {
                    $inc: { count: 1 },
                    $setOnInsert: { expiresAt },
                },
                { returnDocument: "after", upsert: true }
            );
        } catch (error) {
            if (error.code !== 11000) {
                console.error("Representative Connect rate-limit check failed:", error);
                return res.status(503).json({
                    success: false,
                    message: "Request protection is temporarily unavailable",
                });
            }
            bucket = await RateLimitBucket.findOneAndUpdate(
                filter,
                { $inc: { count: 1 } },
                { returnDocument: "after" }
            );
        }

        if (!bucket) {
            return res.status(503).json({
                success: false,
                message: "Request protection is temporarily unavailable",
            });
        }
        if (bucket.count > limit) {
            const retryAfter = Math.max(
                1,
                Math.ceil((bucketStart.getTime() + windowMs - now) / 1000)
            );
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                success: false,
                message: "Too many Representative Connect requests. Try again shortly.",
            });
        }
        return next();
    };
