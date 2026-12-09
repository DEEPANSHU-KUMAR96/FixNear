import User from "../models/user.model.js";
import { config } from "../config/config.js";
import jwt from "jsonwebtoken";
import {
    isLiveDbDisconnected,
    isMongoTransientError,
    logDatabaseOutage,
    sanitizeDbErrorMessage,
    sendServiceUnavailable,
} from "../utils/db-error.utils.js";

const extractBearerToken = (req) => {
    const authorization = req.headers?.authorization;
    return (
        authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ||
        req.cookies?.token ||
        req.cookies?.accessToken
    );
};

const authenticateRequest = async (req, res, next, { required }) => {
    const bearerToken = extractBearerToken(req);

    if (!bearerToken) {
        if (!required) {
            return next();
        }
        return res.status(401).json({
            message: "Not authorized. Please log in.",
        });
    }

    let decoded;
    try {
        decoded = jwt.verify(bearerToken, config.JWT_SECRET);
    } catch {
        return res.status(401).json({ message: "Authentication failed. Please log in." });
    }

    if (typeof decoded === "string" || !decoded.id || decoded.type === "refresh") {
        return res.status(401).json({ message: "Invalid or expired session. Please log in again." });
    }

    if (isLiveDbDisconnected()) {
        logDatabaseOutage("Auth middleware", {
            name: "MongoNotConnectedError",
            code: "DISCONNECTED",
            message: "MongoDB connection is not ready",
        });
        return sendServiceUnavailable(res);
    }

    let user;
    try {
        user = await User.findById(decoded.id).select("-password");
    } catch (error) {
        if (isMongoTransientError(error)) {
            logDatabaseOutage("Auth middleware user lookup", error);
            return sendServiceUnavailable(res);
        }
        if (error?.name === "CastError") {
            return res.status(401).json({ message: "Invalid or expired session. Please log in again." });
        }
        console.error("[Auth Error] User lookup failed:", sanitizeDbErrorMessage(error));
        return res.status(500).json({
            success: false,
            message: "Internal server error while authenticating.",
        });
    }

    if (!user) {
        return res.status(401).json({ message: "User account no longer exists." });
    }

    req.user = user;
    return next();
};

export const protect = (req, res, next) => authenticateRequest(req, res, next, { required: true });

export const optionalProtect = (req, res, next) => authenticateRequest(req, res, next, { required: false });
