import express from 'express';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import cors from 'cors';
import { config } from './config/config.js';
import {
    isMongoTransientError,
    logDatabaseOutage,
    sanitizeDbErrorMessage,
    sendServiceUnavailable,
} from './utils/db-error.utils.js';

import authRouter from './routes/auth.routes.js';
import issueRouter from './routes/issue.routes.js';
import contactRouter from './routes/contact.routes.js';
import adminRouter from './routes/admin.routes.js';
import notificationRouter from './routes/notification.routes.js';
import aiRoutes from './routes/ai.routes.js'
import representativeRouter from './routes/representative.routes.js';

const app = express();


const allowedOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://fix-near-git-main-deepanshu-kumar96s-projects.vercel.app',
    config.FRONTEND_URL
]
    .filter(Boolean)
    .map(origin => origin.trim().replace(/\/$/, ''));

app.use(cors({
    origin: function (origin, callback) {
        if (
            !origin ||
            allowedOrigins.includes(origin.replace(/\/$/, '')) ||
            origin.startsWith('http://localhost:')
        ) {
            return callback(null, true);
        }

        console.error('[CORS] Blocked origin:', origin);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));


app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: "10mb" }));

app.use(cookieParser());
app.use(morgan('dev'));

app.use("/api/auth", authRouter);
app.use("/api/issues", issueRouter);
app.use("/api/contacts", contactRouter);
app.use("/api/admin", adminRouter);
app.use("/api/notifications", notificationRouter);
app.use("/api/ai", aiRoutes);
app.use("/api/representatives", representativeRouter);

app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    if (isMongoTransientError(err)) {
        logDatabaseOutage(`${req.method} ${req.originalUrl}`, err);
        return sendServiceUnavailable(res);
    }

    if (err?.type === "entity.parse.failed" || err?.name === "MulterError") {
        return res.status(400).json({
            success: false,
            message: err.message || "Invalid request payload",
        });
    }

    console.error(`[Unhandled Error] ${req.method} ${req.originalUrl}:`, sanitizeDbErrorMessage(err));
    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
    return res.status(status).json({
        success: false,
        message: status === 503 ? "Service temporarily unavailable. Please try again." : "Internal server error",
    });
});

export default app;
