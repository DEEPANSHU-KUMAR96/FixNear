import test from "node:test";
import assert from "node:assert/strict";
import authReducer, {
    getUserFail,
    getUserSuccess,
    getUserUnavailable,
    loginSuccess,
} from "../features/auth/state/authSlice.js";
import {
    isTransientUnavailableError,
    normalizeApiError,
    rehydrateAuthSession,
    SERVICE_UNAVAILABLE_MESSAGE,
} from "./api-error.utils.js";

test("normalizeApiError identifies HTTP 503 and network errors without misclassifying 401", () => {
    const err503 = normalizeApiError({
        response: {
            status: 503,
            data: {
                success: false,
                code: "SERVICE_UNAVAILABLE",
                message: SERVICE_UNAVAILABLE_MESSAGE,
            },
        },
    });
    assert.equal(err503.status, 503);
    assert.equal(err503.isServiceUnavailable, true);
    assert.equal(err503.message, SERVICE_UNAVAILABLE_MESSAGE);

    const networkErr = normalizeApiError({
        isAxiosError: true,
        code: "ERR_NETWORK",
        message: "Network Error",
    });
    assert.equal(networkErr.isServiceUnavailable, true);
    assert.equal(networkErr.message, SERVICE_UNAVAILABLE_MESSAGE);

    const err401 = normalizeApiError({
        response: {
            status: 401,
            data: { message: "Authentication failed. Please log in." },
        },
    });
    assert.equal(err401.status, 401);
    assert.equal(err401.isServiceUnavailable, false);
    assert.equal(isTransientUnavailableError(err401), false);
});

test("authSlice getUserUnavailable preserves active authenticated session instead of logging out", () => {
    let state = authReducer(
        undefined,
        loginSuccess({
            user: { _id: "u1", name: "Citizen", role: "user" },
            token: "jwt-token",
        })
    );

    assert.equal(state.isAuthenticated, true);
    assert.equal(state.token, "jwt-token");

    state = authReducer(state, getUserUnavailable(SERVICE_UNAVAILABLE_MESSAGE));
    assert.equal(state.isAuthenticated, true);
    assert.equal(state.user?.name, "Citizen");
    assert.equal(state.token, "jwt-token");
    assert.equal(state.serviceUnavailable, true);
    assert.equal(state.error, SERVICE_UNAVAILABLE_MESSAGE);

    state = authReducer(state, getUserSuccess({ user: { _id: "u1", name: "Citizen", role: "user" } }));
    assert.equal(state.serviceUnavailable, false);
    assert.equal(state.error, null);
});

test("rehydrateAuthSession keeps stored token on 503 and removes token on 401", async () => {
    let storedToken = "valid-stored-jwt";
    const storage = {
        removeItem(key) {
            if (key === "token") storedToken = null;
        },
    };

    let reduxState = authReducer(undefined, { type: "@@INIT" });
    const dispatch = (action) => {
        reduxState = authReducer(reduxState, action);
    };

    // 1. Temporary 503 outage must NOT log user out or remove stored token
    const result503 = await rehydrateAuthSession({
        token: storedToken,
        fetchUser: async () => {
            const err = new Error(SERVICE_UNAVAILABLE_MESSAGE);
            err.status = 503;
            err.isServiceUnavailable = true;
            throw err;
        },
        dispatch,
        actions: {
            getUserSuccess,
            getUserFail,
            getUserUnavailable: (message) => getUserUnavailable({ message, token: storedToken }),
        },
        storage,
    });

    assert.equal(result503.status, "unavailable");
    assert.equal(storedToken, "valid-stored-jwt");
    assert.equal(reduxState.token, "valid-stored-jwt");
    assert.equal(reduxState.serviceUnavailable, true);
    assert.equal(reduxState.error, SERVICE_UNAVAILABLE_MESSAGE);

    // 2. Real 401 MUST clear token and reset authenticated state
    const result401 = await rehydrateAuthSession({
        token: storedToken,
        fetchUser: async () => {
            const err = new Error("Authentication failed. Please log in.");
            err.status = 401;
            err.isServiceUnavailable = false;
            throw err;
        },
        dispatch,
        actions: {
            getUserSuccess,
            getUserFail,
            getUserUnavailable: (message) => getUserUnavailable({ message, token: storedToken }),
        },
        storage,
    });

    assert.equal(result401.status, "invalid_session");
    assert.equal(storedToken, null);
    assert.equal(reduxState.token, null);
    assert.equal(reduxState.user, null);
    assert.equal(reduxState.isAuthenticated, false);
    assert.equal(reduxState.serviceUnavailable, false);
});
