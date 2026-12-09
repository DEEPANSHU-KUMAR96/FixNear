import mongoose from "mongoose";
import { config } from "../config/config.js";
import {
    isMongoTransientError,
    logDatabaseOutage,
    logDatabaseRecovered,
    markDatabaseConnected,
    markDatabaseDisconnected,
    sanitizeDbErrorMessage,
} from "../utils/db-error.utils.js";

const parsePositiveInt = (value, fallback, { allowZero = false } = {}) => {
    if (value === undefined || value === null || value === "") {
        return fallback;
    }

    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }

    if (allowZero ? parsed < 0 : parsed <= 0) {
        return fallback;
    }

    return parsed;
};

export const getMongooseConnectOptions = (env = process.env) => ({
    serverSelectionTimeoutMS: parsePositiveInt(env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 10000),
    connectTimeoutMS: parsePositiveInt(env.MONGO_CONNECT_TIMEOUT_MS, 10000),
    socketTimeoutMS: parsePositiveInt(env.MONGO_SOCKET_TIMEOUT_MS, 45000),
    heartbeatFrequencyMS: parsePositiveInt(env.MONGO_HEARTBEAT_FREQUENCY_MS, 10000),
    maxPoolSize: parsePositiveInt(env.MONGO_MAX_POOL_SIZE, 10),
    minPoolSize: parsePositiveInt(env.MONGO_MIN_POOL_SIZE, 0, { allowZero: true }),
    retryWrites: true,
    retryReads: true,
});

const registeredConnections = new WeakSet();

export const registerDatabaseEventListeners = (connection = mongoose.connection) => {
    if (!connection || typeof connection.on !== "function" || registeredConnections.has(connection)) {
        return false;
    }

    registeredConnections.add(connection);

    let wasDisconnected = false;

    connection.on("connected", () => {
        markDatabaseConnected();
        if (wasDisconnected) {
            wasDisconnected = false;
            logDatabaseRecovered();
        }
    });

    connection.on("reconnected", () => {
        markDatabaseConnected();
        wasDisconnected = false;
        logDatabaseRecovered();
    });

    connection.on("disconnected", () => {
        wasDisconnected = true;
        markDatabaseDisconnected();
        logDatabaseOutage("Mongoose connection", {
            name: "MongoTopologyDisconnected",
            code: "DISCONNECTED",
            message: "MongoDB connection lost; driver monitoring for recovery",
        });
    });

    connection.on("error", (err) => {
        if (isMongoTransientError(err)) {
            wasDisconnected = true;
            markDatabaseDisconnected();
            logDatabaseOutage("Mongoose connection error", err);
            return;
        }
        console.error("[DB Error] Mongoose connection error:", sanitizeDbErrorMessage(err));
    });

    return true;
};

const connectToDb = async () => {
    registerDatabaseEventListeners(mongoose.connection);

    try {
        await mongoose.connect(config.MONGO_URI, getMongooseConnectOptions());
        markDatabaseConnected();
        console.log("database connected successfully");
    } catch (err) {
        logDatabaseOutage("Initial database connection failed", err);
        throw err;
    }
};

export default connectToDb;
