import mongoose from "mongoose";
import app from "./app.js";
import { config } from "./config/config.js";
import connectToDb from "./config/database.js";
import { startAutomaticEscalationWorker } from "./workers/automatic-escalation.worker.js";

const parseGraceMs = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const isEscalationWorkerDisabled = () =>
    String(process.env.ESCALATION_WORKER_ENABLED || "")
        .trim()
        .toLowerCase() === "false";

export const startServer = async ({
    appInstance = app,
    port = config.PORT || 8000,
    connectToDbFn = connectToDb,
    startWorkerFn = startAutomaticEscalationWorker,
    isWorkerDisabledFn = isEscalationWorkerDisabled,
    mongooseInstance = mongoose,
    isShuttingDownFn = () => false,
} = {}) => {
    let escalationWorker = null;

    await connectToDbFn();

    if (isShuttingDownFn()) {
        return { started: false, aborted: true, server: null, escalationWorker: null };
    }

    if (mongooseInstance?.connection?.readyState !== 1) {
        throw new Error(
            "[Startup] MongoDB connection is not ready after connectToDb(); aborting server startup."
        );
    }

    if (isWorkerDisabledFn()) {
        console.info(
            "[EscalationWorker] Disabled via ESCALATION_WORKER_ENABLED=false; starting HTTP server without escalation worker."
        );
    } else {
        try {
            escalationWorker = await startWorkerFn();
        } catch (error) {
            console.error(
                "[EscalationWorker] Fatal: automatic escalation worker startup failed; aborting HTTP server startup:",
                error
            );
            if (mongooseInstance?.connection && mongooseInstance.connection.readyState !== 0) {
                await mongooseInstance.connection.close().catch(() => {});
            }
            throw error;
        }
    }

    if (isShuttingDownFn()) {
        await escalationWorker?.stop?.();
        return { started: false, aborted: true, server: null, escalationWorker: null };
    }

    try {
        const server = await new Promise((resolve, reject) => {
            let settled = false;
            let httpServer;
            const onError = (err) => {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            };
            httpServer = appInstance.listen(port, () => {
                if (!settled) {
                    settled = true;
                    httpServer?.off?.("error", onError);
                    resolve(httpServer);
                }
            });
            httpServer?.once?.("error", onError);
        });

        console.log(`server is running on port ${port}`);
        return { started: true, server, escalationWorker };
    } catch (error) {
        await escalationWorker?.stop?.();
        if (mongooseInstance?.connection && mongooseInstance.connection.readyState !== 0) {
            await mongooseInstance.connection.close().catch(() => {});
        }
        throw error;
    }
};

export const createShutdownHandler = ({
    getState,
    markShuttingDown,
    mongooseInstance = mongoose,
    exitFn = (code) => process.exit(code),
    shutdownGraceMs = parseGraceMs(process.env.ESCALATION_SHUTDOWN_GRACE_MS, 9500),
    workerGraceMs = parseGraceMs(process.env.ESCALATION_WORKER_STOP_GRACE_MS, 8000),
} = {}) => {
    let shutdownPromise = null;

    return (signal) => {
        if (shutdownPromise) {
            return shutdownPromise;
        }

        markShuttingDown?.();

        shutdownPromise = (async () => {
            console.log(`Received ${signal}, shutting down gracefully...`);
            let forceTimer;

            const runCleanup = async () => {
                const { escalationWorker, server } = getState?.() || {};

                if (escalationWorker?.stop) {
                    await escalationWorker.stop({ graceMs: workerGraceMs });
                }

                if (server?.close) {
                    await new Promise((resolve) => {
                        let resolved = false;
                        const done = () => {
                            if (!resolved) {
                                resolved = true;
                                resolve();
                            }
                        };
                        server.close(done);
                        const closeTimer = setTimeout(done, Math.min(2000, shutdownGraceMs));
                        closeTimer.unref?.();
                    });
                }

                if (
                    mongooseInstance?.connection &&
                    mongooseInstance.connection.readyState !== 0
                ) {
                    await mongooseInstance.connection.close();
                }
            };

            try {
                if (Number.isFinite(shutdownGraceMs) && shutdownGraceMs > 0) {
                    await Promise.race([
                        runCleanup(),
                        new Promise((resolve) => {
                            forceTimer = setTimeout(() => {
                                console.warn(
                                    `[Shutdown] Total shutdown grace window (${shutdownGraceMs}ms) reached; forcing clean process exit.`
                                );
                                resolve();
                            }, shutdownGraceMs);
                            forceTimer.unref?.();
                        }),
                    ]);
                } else {
                    await runCleanup();
                }
            } finally {
                if (forceTimer) {
                    clearTimeout(forceTimer);
                }
            }

            exitFn(0);
        })();

        return shutdownPromise;
    };
};
