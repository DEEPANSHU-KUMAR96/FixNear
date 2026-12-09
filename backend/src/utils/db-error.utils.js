import mongoose from "mongoose";

export const SERVICE_UNAVAILABLE_CODE = "SERVICE_UNAVAILABLE";
export const SERVICE_UNAVAILABLE_MESSAGE = "Service temporarily unavailable. Please try again.";

const TRANSIENT_ERROR_NAMES = new Set([
    "MongoNetworkError",
    "MongoNetworkTimeoutError",
    "MongoServerSelectionError",
    "MongooseServerSelectionError",
    "MongoTopologyClosedError",
    "MongoWaitQueueTimeoutError",
    "MongoNotConnectedError",
    "MongoPoolClearedError",
]);

const NON_TRANSIENT_ERROR_NAMES = new Set([
    "ValidationError",
    "CastError",
    "StrictModeError",
    "VersionError",
    "DocumentNotFoundError",
    "ParallelSaveError",
    "OverwriteModelError",
]);

const TRANSIENT_SYSTEM_CODES = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "EPIPE",
    "ECONNABORTED",
    "ESOCKETTIMEDOUT",
    "ERR_SOCKET_CONNECTION_TIMEOUT",
]);

const TRANSIENT_MONGO_CODES = new Set([
    6,     // HostUnreachable
    7,     // HostNotFound
    89,    // NetworkTimeout
    91,    // ShutdownInProgress
    189,   // PrimarySteppedDown
    262,   // ExceededTimeLimit
    9001,  // SocketException
    10107, // NotWritablePrimary
    11600, // InterruptedAtShutdown
    11602, // InterruptedDueToReplStateChange
    13435, // NotPrimaryNoSecondaryOk
    13436, // NotPrimaryOrSecondary
]);

const TRANSIENT_LABELS = ["ResetPool", "RetryableWriteError", "NetworkError"];

const TRANSIENT_MESSAGE_PATTERNS = [
    /getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)/i,
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/,
    /Client must be connected before running operations/i,
    /buffering timed out after/i,
    /Topology is closed/i,
    /Server selection timed out/i,
    /Could not connect to any servers in your MongoDB Atlas cluster/i,
    /failed to connect to server/i,
    /connection (?:timed out|closed)/i,
    /socket .* closed/i,
    /pool .* cleared/i,
    /MongoDB connection is not ready/i,
];

const DEFAULT_OUTAGE_LOG_THROTTLE_MS = 15000;

let liveDbLifecycleEnabled = false;
let liveDbDisconnected = false;
const outageLogState = new Map();

export const markDatabaseConnectionAttempted = () => {
    liveDbLifecycleEnabled = true;
};

export const markDatabaseConnected = () => {
    liveDbLifecycleEnabled = true;
    liveDbDisconnected = false;
};

export const markDatabaseDisconnected = () => {
    if (liveDbLifecycleEnabled) {
        liveDbDisconnected = true;
    }
};

export const isLiveDbDisconnected = (readyState = mongoose.connection?.readyState) => {
    if (!liveDbLifecycleEnabled) {
        return false;
    }

    if (liveDbDisconnected) {
        return true;
    }

    return typeof readyState === "number" && readyState !== 1;
};

export const resetDbResilienceState = () => {
    liveDbLifecycleEnabled = false;
    liveDbDisconnected = false;
    outageLogState.clear();
};

export const sanitizeDbErrorMessage = (error) => {
    const raw = typeof error === "string"
        ? error
        : typeof error?.message === "string"
            ? error.message
            : "Unknown database error";

    return raw
        .replace(/mongodb(\+srv)?:\/\/[^@\s]+@/gi, "mongodb$1://***@")
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 300);
};

const getNestedCandidateErrors = (error) => {
    const candidates = [];
    if (error.cause && typeof error.cause === "object") {
        candidates.push(error.cause);
    }
    if (error.reason && typeof error.reason === "object") {
        if (error.reason.error && typeof error.reason.error === "object") {
            candidates.push(error.reason.error);
        }
        const servers = error.reason.servers;
        if (servers instanceof Map) {
            for (const serverDesc of servers.values()) {
                if (serverDesc?.error && typeof serverDesc.error === "object") {
                    candidates.push(serverDesc.error);
                }
            }
        } else if (servers && typeof servers === "object") {
            for (const serverDesc of Object.values(servers)) {
                if (serverDesc?.error && typeof serverDesc.error === "object") {
                    candidates.push(serverDesc.error);
                }
            }
        }
    }
    return candidates;
};

const checkSingleErrorTransient = (error, depth, seen) => {
    if (!error || typeof error !== "object" || depth > 4 || seen.has(error)) {
        return false;
    }
    seen.add(error);

    if (NON_TRANSIENT_ERROR_NAMES.has(error.name) || error.code === 11000) {
        return false;
    }

    if (TRANSIENT_ERROR_NAMES.has(error.name)) {
        return true;
    }

    if (typeof error.code === "string" && TRANSIENT_SYSTEM_CODES.has(error.code)) {
        return true;
    }

    if (typeof error.code === "number" && TRANSIENT_MONGO_CODES.has(error.code)) {
        return true;
    }

    if (typeof error.hasErrorLabel === "function") {
        for (const label of TRANSIENT_LABELS) {
            if (error.hasErrorLabel(label)) {
                return true;
            }
        }
    }

    if (Array.isArray(error.errorLabels)) {
        if (error.errorLabels.some((label) => TRANSIENT_LABELS.includes(label))) {
            return true;
        }
    }

    if (typeof error.message === "string") {
        if (TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(error.message))) {
            return true;
        }
    }

    for (const nested of getNestedCandidateErrors(error)) {
        if (checkSingleErrorTransient(nested, depth + 1, seen)) {
            return true;
        }
    }

    return false;
};

export const isMongoTransientError = (error) => {
    return checkSingleErrorTransient(error, 0, new Set());
};

const extractTransientSignature = (error) => {
    if (!error || typeof error !== "object") {
        return { name: "Error", code: "UNKNOWN" };
    }

    const code = error.code || error.cause?.code || "TRANSIENT";
    const name = error.name || "Error";
    return { name, code: String(code) };
};

export const logDatabaseOutage = (context, error, options = {}) => {
    const throttleMs = Number.isFinite(options.throttleMs)
        ? options.throttleMs
        : DEFAULT_OUTAGE_LOG_THROTTLE_MS;
    const logger = typeof options.logger === "function" ? options.logger : console.error;
    const now = typeof options.now === "number" ? options.now : Date.now();

    const { name, code } = extractTransientSignature(error);
    const key = `${name}:${code}`;
    const existing = outageLogState.get(key);

    if (existing && now - existing.lastLoggedAt < throttleMs) {
        existing.suppressedCount += 1;
        return false;
    }

    const suppressedNote = existing?.suppressedCount
        ? ` (+${existing.suppressedCount} similar errors suppressed)`
        : "";
    const sanitized = sanitizeDbErrorMessage(error);

    outageLogState.set(key, {
        lastLoggedAt: now,
        suppressedCount: 0,
    });

    logger(`[DB Unavailable] ${context} (${name}/${code}): ${sanitized}${suppressedNote}`);
    return true;
};

export const logDatabaseRecovered = (logger = console.info) => {
    let suppressedTotal = 0;
    for (const entry of outageLogState.values()) {
        suppressedTotal += entry.suppressedCount || 0;
    }
    outageLogState.clear();
    const note = suppressedTotal > 0 ? ` (${suppressedTotal} suppressed outage logs cleared)` : "";
    logger(`[DB Recovered] MongoDB connection restored${note}`);
};

export const sendServiceUnavailable = (res) => {
    return res.status(503).json({
        success: false,
        code: SERVICE_UNAVAILABLE_CODE,
        message: SERVICE_UNAVAILABLE_MESSAGE,
    });
};

export const guardDatabaseReady = (res, context = "Database request") => {
    if (!isLiveDbDisconnected()) {
        return true;
    }

    logDatabaseOutage(context, {
        name: "MongoNotConnectedError",
        code: "DISCONNECTED",
        message: "MongoDB connection is not ready",
    });
    sendServiceUnavailable(res);
    return false;
};

export const handleControllerError = (res, error, options = {}) => {
    const {
        context = "Controller operation",
        fallbackMessage = "Internal server error",
    } = options;

    if (isMongoTransientError(error)) {
        logDatabaseOutage(context, error);
        return sendServiceUnavailable(res);
    }

    console.error(`[API Error] ${context}:`, sanitizeDbErrorMessage(error));
    return res.status(500).json({
        success: false,
        message: fallbackMessage,
    });
};
