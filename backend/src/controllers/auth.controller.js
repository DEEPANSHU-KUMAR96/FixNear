import User from "../models/user.model.js";
import {
    clearAuthCookies,
    clearAccessTokenCookie,
    createAccessToken,
    sendTokenResponse,
} from "../utils/auth.utils.js";
import { createHash, randomBytes } from "node:crypto";
import {
    isPasswordResetEmailConfigured,
    sendPasswordResetEmail,
} from "../services/email.service.js";
import {
    guardDatabaseReady,
    handleControllerError,
    sanitizeDbErrorMessage,
} from "../utils/db-error.utils.js";

export const registerUser = async (req, res) => {
    const { name, email, password } = req.body;

    if (!guardDatabaseReady(res, "registerUser")) {
        return;
    }

    try {
        const normalizedEmail = email ? email.toLowerCase().trim() : '';

        const isUserAllReadyExisted = await User.findOne({ email: normalizedEmail });

        if (isUserAllReadyExisted) {
            return res.status(400).json({
                message: 'An account with this email already exists'
            });
        }

        const user = await User.create({
            name: name ? name.trim() : name,
            email: normalizedEmail,
            password,
            role: 'user' 
        });
        await sendTokenResponse(user, res, "User registered successfully");
    }
    catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({
                message: 'An account with this email already exists'
            });
        }
        if (error.name === 'ValidationError') {
            const messages = Object.values(error.errors).map(val => val.message);
            return res.status(400).json({
                message: messages.join('. ')
            });
        }
        return handleControllerError(res, error, {
            context: "registerUser",
            fallbackMessage: "Error registering user",
        });
    }
};

export const loginUser = async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        return res.status(400).json({
            success: false,
            message: "Email and password are required",
        });
    }

    if (!guardDatabaseReady(res, "loginUser")) {
        return;
    }

    try {
        const normalizedEmail = email.toLowerCase().trim();
        const user = await User.findOne({ email: normalizedEmail }).select("+password");

        if (!user) {
            return res.status(404).json({
                message: 'No account found with this email'
            });
        }

        const isMatch = await user.comparePassword(password);

        if (!isMatch) {
            return res.status(400).json({
                message: 'Invalid email or password'
            });
        }
        await sendTokenResponse(user, res, "User logged in successfully");
    } catch (error) {
        return handleControllerError(res, error, {
            context: "loginUser",
            fallbackMessage: "Error logging in",
        });
    }
};

export const logoutUser = async (req, res) => {
    clearAuthCookies(res);
    res.status(200).json({
        message: 'User logged out successfully'
    });
};

export const getUser = async (req, res) => {
    res.status(200).json({
        success: true,
        user: req.user
    });
};

export const refreshToken = async (req, res) => {
    const accessToken = createAccessToken(req.user._id);
    clearAccessTokenCookie(res);

    return res.status(200).json({
        success: true,
        message: "Token refreshed successfully",
        accessToken,
    });
};

export const forgotPassword = async (req, res) => {
    if (!isPasswordResetEmailConfigured()) {
        return res.status(503).json({
            success: false,
            message: "Password reset email is temporarily unavailable",
        });
    }

    if (!guardDatabaseReady(res, "forgotPassword")) {
        return;
    }

    try {
        const email = req.body.email.trim().toLowerCase();
        const user = await User.findOne({ email, authProvider: "local" });

        if (user) {
            const resetToken = randomBytes(32).toString("hex");
            user.passwordResetToken = createHash("sha256").update(resetToken).digest("hex");
            user.passwordResetExpires = new Date(Date.now() + 15 * 60 * 1000);
            await user.save();

            try {
                await sendPasswordResetEmail(user.email, resetToken);
            } catch (error) {
                user.passwordResetToken = undefined;
                user.passwordResetExpires = undefined;
                try {
                    await user.save();
                } catch (cleanupError) {
                    console.error("Failed to clear an unsent password reset token:", sanitizeDbErrorMessage(cleanupError));
                }
                console.error("Failed to send password reset email:", sanitizeDbErrorMessage(error));
                return res.status(503).json({
                    success: false,
                    message: "Password reset email is temporarily unavailable",
                });
            }
        }

        return res.status(200).json({
            success: true,
            message: "If an account exists for that email, password reset instructions will be sent.",
        });
    } catch (error) {
        return handleControllerError(res, error, {
            context: "forgotPassword",
            fallbackMessage: "Unable to process password reset request",
        });
    }
};

export const resetPassword = async (req, res) => {
    if (!guardDatabaseReady(res, "resetPassword")) {
        return;
    }

    try {
        const tokenHash = createHash("sha256").update(req.body.token).digest("hex");
        const user = await User.findOne({
            passwordResetToken: tokenHash,
            passwordResetExpires: { $gt: new Date() },
            authProvider: "local",
        }).select("+passwordResetToken +passwordResetExpires");

        if (!user) {
            return res.status(400).json({
                success: false,
                message: "Reset token is invalid or expired",
            });
        }

        user.password = req.body.password;
        user.passwordResetToken = undefined;
        user.passwordResetExpires = undefined;
        await user.save();
        clearAuthCookies(res);

        return res.status(200).json({
            success: true,
            message: "Password reset successfully",
        });
    } catch (error) {
        if (error.name === "ValidationError") {
            const messages = Object.values(error.errors).map((val) => val.message);
            return res.status(400).json({
                success: false,
                message: messages.join(". "),
            });
        }
        return handleControllerError(res, error, {
            context: "resetPassword",
            fallbackMessage: "Unable to reset password",
        });
    }
};
