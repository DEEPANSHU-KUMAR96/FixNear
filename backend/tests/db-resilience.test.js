import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";

process.env.PORT ??= "3000";
process.env.MONGO_URI ??= "mongodb+srv://testuser:testsecret@cluster0.example.mongodb.net/fixnear";
process.env.JWT_SECRET ??= "test-jwt-secret-key-for-db-resilience";
process.env.JWT_REFRESH_SECRET ??= "test-refresh-secret-key-for-db-resilience";
process.env.GOOGLE_CLIENT_SECRET ??= "test-google-secret";
process.env.GOOGLE_CLIENT_ID ??= "test-google-id";
process.env.FRONTEND_URL ??= "http://localhost:5173";
process.env.GOOGLE_REDIRECT_URI ??= "http://localhost:3000/api/auth/google/callback";
process.env.IMAGEKIT_PUBLIC_KEY ??= "test-imagekit-public";
process.env.IMAGEKIT_PRIVATE_KEY ??= "test-imagekit-private";
process.env.GROQ_API_KEY ??= "test-groq-key";
process.env.GROQ_MODEL ??= "llama-3.3-70b-versatile";
process.env.GMAIL_REFRESH_TOKEN ??= "test-gmail-refresh";
process.env.GMAIL_SENDER_EMAIL ??= "noreply@example.com";

const jwt = (await import("jsonwebtoken")).default;
const { config } = await import("../src/config/config.js");
const { default: app } = await import("../src/app.js");
const { default: User } = await import("../src/models/user.model.js");
const { default: Issue } = await import("../src/models/issue.model.js");
const {
    getMongooseConnectOptions,
    registerDatabaseEventListeners,
} = await import("../src/config/database.js");
const {
    SERVICE_UNAVAILABLE_CODE,
    SERVICE_UNAVAILABLE_MESSAGE,
    isLiveDbDisconnected,
    isMongoTransientError,
    logDatabaseOutage,
    logDatabaseRecovered,
    markDatabaseConnected,
    markDatabaseDisconnected,
    resetDbResilienceState,
    sanitizeDbErrorMessage,
} = await import("../src/utils/db-error.utils.js");

const startTestHttpServer = async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
};

const createFindChain = (resultOrError, shouldReject = false) => ({
    select() {
        return this;
    },
    sort() {
        if (shouldReject) {
            return Promise.reject(resultOrError);
        }
        return Promise.resolve(resultOrError);
    },
});

test("db-error.utils classifies MongoDB DNS/network failures accurately and excludes validation errors", () => {
    const dnsErr = new Error("getaddrinfo ENOTFOUND cluster0.example.mongodb.net");
    dnsErr.code = "ENOTFOUND";
    dnsErr.name = "MongoNetworkError";

    const nestedSelectionErr = new Error("Server selection timed out after 10000 ms");
    nestedSelectionErr.name = "MongooseServerSelectionError";
    nestedSelectionErr.reason = {
        servers: new Map([
            [
                "shard-00-00.example.mongodb.net:27017",
                {
                    error: Object.assign(new Error("getaddrinfo ENOTFOUND shard-00-00.example.mongodb.net"), {
                        code: "ENOTFOUND",
                    }),
                },
            ],
        ]),
    };

    const validationErr = new Error("User validation failed");
    validationErr.name = "ValidationError";

    const dupKeyErr = new Error("E11000 duplicate key error");
    dupKeyErr.code = 11000;

    assert.equal(isMongoTransientError(dnsErr), true);
    assert.equal(isMongoTransientError(nestedSelectionErr), true);
    assert.equal(isMongoTransientError(new Error("Client must be connected before running operations")), true);
    assert.equal(isMongoTransientError(validationErr), false);
    assert.equal(isMongoTransientError(dupKeyErr), false);
    assert.equal(isMongoTransientError({ name: "CastError", message: "Cast to ObjectId failed" }), false);
});

test("db-error.utils sanitizes URI credentials and throttles repeated outage logs", () => {
    resetDbResilienceState();

    const sanitized = sanitizeDbErrorMessage(
        new Error("Failed connecting to mongodb+srv://admin:supersecret@cluster0.mongodb.net/fixnear\nline2")
    );
    assert.equal(sanitized.includes("supersecret"), false);
    assert.equal(sanitized.includes("mongodb+srv://***@cluster0.mongodb.net/fixnear"), true);

    const loggedMessages = [];
    const logger = (msg) => loggedMessages.push(msg);
    const err = Object.assign(new Error("getaddrinfo ENOTFOUND cluster0.mongodb.net"), {
        name: "MongoNetworkError",
        code: "ENOTFOUND",
    });

    assert.equal(logDatabaseOutage("GET /api/issues/all", err, { logger, now: 1000, throttleMs: 10000 }), true);
    assert.equal(logDatabaseOutage("GET /api/auth/me", err, { logger, now: 2000, throttleMs: 10000 }), false);
    assert.equal(logDatabaseOutage("GET /api/issues/all", err, { logger, now: 3000, throttleMs: 10000 }), false);
    assert.equal(loggedMessages.length, 1);

    assert.equal(logDatabaseOutage("GET /api/issues/all", err, { logger, now: 12001, throttleMs: 10000 }), true);
    assert.equal(loggedMessages.length, 2);
    assert.match(loggedMessages[1], /\+2 similar errors suppressed/);

    const recoveredMessages = [];
    logDatabaseRecovered((msg) => recoveredMessages.push(msg));
    assert.equal(recoveredMessages.length, 1);
    assert.match(recoveredMessages[0], /MongoDB connection restored/);
});

test("database configuration builds safe timeouts/pool options and tracks disconnect/reconnect events", () => {
    resetDbResilienceState();

    const defaults = getMongooseConnectOptions({});
    assert.equal(defaults.serverSelectionTimeoutMS, 10000);
    assert.equal(defaults.connectTimeoutMS, 10000);
    assert.equal(defaults.socketTimeoutMS, 45000);
    assert.equal(defaults.heartbeatFrequencyMS, 10000);
    assert.equal(defaults.maxPoolSize, 10);
    assert.equal(defaults.minPoolSize, 0);
    assert.equal(defaults.retryWrites, true);
    assert.equal(defaults.retryReads, true);

    const overridden = getMongooseConnectOptions({
        MONGO_SERVER_SELECTION_TIMEOUT_MS: "5000",
        MONGO_MAX_POOL_SIZE: "25",
    });
    assert.equal(overridden.serverSelectionTimeoutMS, 5000);
    assert.equal(overridden.maxPoolSize, 25);

    const fakeConn = new EventEmitter();
    assert.equal(registerDatabaseEventListeners(fakeConn), true);
    assert.equal(registerDatabaseEventListeners(fakeConn), false);

    fakeConn.emit("connected");
    assert.equal(isLiveDbDisconnected(1), false);

    fakeConn.emit("disconnected");
    assert.equal(isLiveDbDisconnected(0), true);

    fakeConn.emit("reconnected");
    assert.equal(isLiveDbDisconnected(1), false);

    resetDbResilienceState();
});

test("GET /api/auth/me returns 503 on MongoDB DNS failure, 401 on invalid JWT, and 200 when DB recovers", async () => {
    resetDbResilienceState();
    const originalFindById = User.findById;
    const validAccessToken = jwt.sign({ id: "507f1f77bcf86cd799439011" }, config.JWT_SECRET, {
        expiresIn: "15m",
    });

    const server = await startTestHttpServer();
    try {
        // 1. Valid JWT + MongoDB DNS failure -> 503 without leaking hostnames
        User.findById = () => ({
            select: async () => {
                const err = new Error("getaddrinfo ENOTFOUND secret-shard.mongodb.net");
                err.code = "ENOTFOUND";
                err.name = "MongoNetworkError";
                throw err;
            },
        });

        const res503 = await fetch(`${server.baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${validAccessToken}` },
        });
        const body503 = await res503.json();

        assert.equal(res503.status, 503);
        assert.equal(body503.success, false);
        assert.equal(body503.code, SERVICE_UNAVAILABLE_CODE);
        assert.equal(body503.message, SERVICE_UNAVAILABLE_MESSAGE);
        assert.equal(JSON.stringify(body503).includes("secret-shard.mongodb.net"), false);

        // 2. Genuinely invalid JWT -> still 401
        const resInvalidJwt = await fetch(`${server.baseUrl}/api/auth/me`, {
            headers: { Authorization: "Bearer invalid.jwt.token" },
        });
        assert.equal(resInvalidJwt.status, 401);

        // 3. Missing token -> still 401
        const resMissingJwt = await fetch(`${server.baseUrl}/api/auth/me`);
        assert.equal(resMissingJwt.status, 401);

        // 4. DB connectivity restored -> 200 succeeds
        User.findById = () => ({
            select: async () => ({
                _id: "507f1f77bcf86cd799439011",
                name: "Test Citizen",
                email: "citizen@example.com",
                role: "user",
            }),
        });

        const res200 = await fetch(`${server.baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${validAccessToken}` },
        });
        const body200 = await res200.json();

        assert.equal(res200.status, 200);
        assert.equal(body200.success, true);
        assert.equal(body200.user.email, "citizen@example.com");
    } finally {
        User.findById = originalFindById;
        resetDbResilienceState();
        await server.close();
    }
});

test("GET /api/auth/me fails fast with 503 when live DB is marked disconnected, and succeeds once reconnected", async () => {
    resetDbResilienceState();
    const originalFindById = User.findById;
    const validAccessToken = jwt.sign({ id: "507f1f77bcf86cd799439011" }, config.JWT_SECRET, {
        expiresIn: "15m",
    });

    let findByIdCalled = 0;
    User.findById = () => {
        findByIdCalled += 1;
        return {
            select: async () => ({
                _id: "507f1f77bcf86cd799439011",
                name: "Recovered User",
                email: "recovered@example.com",
                role: "user",
            }),
        };
    };

    const server = await startTestHttpServer();
    try {
        markDatabaseConnected();
        markDatabaseDisconnected();

        const res503 = await fetch(`${server.baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${validAccessToken}` },
        });
        assert.equal(res503.status, 503);
        assert.equal(findByIdCalled, 0);

        markDatabaseConnected();
        // Force mongoose readyState check fallback to see 503 is cleared once connected state is marked
        // Since mongoose itself isn't connected to a real Atlas cluster in unit tests, clear lifecycle flag
        resetDbResilienceState();

        const res200 = await fetch(`${server.baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${validAccessToken}` },
        });
        assert.equal(res200.status, 200);
        assert.equal(findByIdCalled, 1);
    } finally {
        User.findById = originalFindById;
        resetDbResilienceState();
        await server.close();
    }
});

test("GET /api/issues/all returns sanitized 503 on MongoDB outage and succeeds when connectivity returns", async () => {
    resetDbResilienceState();
    const originalFind = Issue.find;

    const server = await startTestHttpServer();
    try {
        const dbDownErr = new Error("Could not connect to any servers in your MongoDB Atlas cluster");
        dbDownErr.name = "MongooseServerSelectionError";
        dbDownErr.cause = Object.assign(new Error("getaddrinfo EAI_AGAIN cluster0.mongodb.net"), {
            code: "EAI_AGAIN",
        });

        Issue.find = () => createFindChain(dbDownErr, true);

        const res503 = await fetch(`${server.baseUrl}/api/issues/all`);
        const body503 = await res503.json();

        assert.equal(res503.status, 503);
        assert.equal(body503.success, false);
        assert.equal(body503.code, SERVICE_UNAVAILABLE_CODE);
        assert.equal(body503.message, SERVICE_UNAVAILABLE_MESSAGE);
        assert.equal(JSON.stringify(body503).includes("cluster0.mongodb.net"), false);
        assert.equal(JSON.stringify(body503).includes("stack"), false);

        Issue.find = () => createFindChain([
            {
                _id: "507f1f77bcf86cd799439022",
                title: "Broken street light",
                description: "Light pole is dark",
                category: "Electricity",
                location: "Main St",
                status: "Reported",
                priority: "High",
                upvotes: [],
                upvotesCount: 0,
            },
        ]);

        const res200 = await fetch(`${server.baseUrl}/api/issues/all`);
        const body200 = await res200.json();

        assert.equal(res200.status, 200);
        assert.equal(body200.success, true);
        assert.equal(body200.issues.length, 1);
        assert.equal(body200.issues[0].title, "Broken street light");
    } finally {
        Issue.find = originalFind;
        resetDbResilienceState();
        await server.close();
    }
});

test("GET /api/auth/refresh-token returns 503 on transient DB failure without clearing refresh cookies", async () => {
    resetDbResilienceState();
    const originalFindById = User.findById;
    const validRefreshToken = jwt.sign(
        { id: "507f1f77bcf86cd799439011", type: "refresh" },
        config.JWT_REFRESH_SECRET,
        { expiresIn: "7d" }
    );

    const server = await startTestHttpServer();
    try {
        User.findById = async () => {
            const err = new Error("getaddrinfo ENOTFOUND cluster0.mongodb.net");
            err.code = "ENOTFOUND";
            err.name = "MongoNetworkError";
            throw err;
        };

        const res = await fetch(`${server.baseUrl}/api/auth/refresh-token`, {
            method: "GET",
            headers: {
                Cookie: `refreshToken=${validRefreshToken}`,
            },
        });
        const body = await res.json();

        assert.equal(res.status, 503);
        assert.equal(body.code, SERVICE_UNAVAILABLE_CODE);
        assert.equal(res.headers.get("set-cookie"), null);
    } finally {
        User.findById = originalFindById;
        resetDbResilienceState();
        await server.close();
    }
});
