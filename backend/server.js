import { config } from "./src/config/config.js";
import { createShutdownHandler, startServer } from "./src/server-lifecycle.js";

const PORT = config.PORT || 8000;
let server = null;
let escalationWorker = null;
let shuttingDown = false;

const shutdown = createShutdownHandler({
    getState: () => ({ server, escalationWorker }),
    markShuttingDown: () => {
        shuttingDown = true;
    },
});

process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
});
process.once("SIGINT", () => {
    void shutdown("SIGINT");
});

startServer({
    port: PORT,
    isShuttingDownFn: () => shuttingDown,
})
    .then((result) => {
        if (result?.started) {
            server = result.server;
            escalationWorker = result.escalationWorker;
        }
    })
    .catch((error) => {
        console.error("[Startup] Fatal backend initialization error; exiting process.", error);
        process.exit(1);
    });