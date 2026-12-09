export const SERVICE_UNAVAILABLE_MESSAGE = "Service temporarily unavailable. Please try again.";

const TRANSIENT_NETWORK_CODES = new Set([
    "ERR_NETWORK",
    "ECONNABORTED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "ECONNREFUSED",
]);

export const getErrorStatus = (err) => {
    if (!err || typeof err !== "object") {
        return null;
    }
    if (typeof err.status === "number") {
        return err.status;
    }
    if (typeof err.response?.status === "number") {
        return err.response.status;
    }
    return null;
};

export const isTransientUnavailableError = (err) => {
    if (!err || typeof err !== "object") {
        return false;
    }

    const status = getErrorStatus(err);
    if (status === 401 || status === 403 || status === 400 || status === 404) {
        return false;
    }

    if (
        status === 503 ||
        err.isServiceUnavailable === true ||
        err.code === "SERVICE_UNAVAILABLE" ||
        err.response?.data?.code === "SERVICE_UNAVAILABLE"
    ) {
        return true;
    }

    if (typeof err.code === "string" && TRANSIENT_NETWORK_CODES.has(err.code) && !err.response) {
        return true;
    }

    if (err.isAxiosError && !err.response) {
        return true;
    }

    return false;
};

export const getApiErrorMessage = (err, fallbackMessage = "Something went wrong") => {
    if (isTransientUnavailableError(err)) {
        return err?.response?.data?.message || SERVICE_UNAVAILABLE_MESSAGE;
    }

    if (typeof err?.response?.data?.message === "string" && err.response.data.message.trim()) {
        return err.response.data.message;
    }
    if (typeof err?.response?.data?.error === "string" && err.response.data.error.trim()) {
        return err.response.data.error;
    }
    if (typeof err?.message === "string" && err.message.trim()) {
        return err.message;
    }
    return fallbackMessage;
};

export const normalizeApiError = (err, fallbackMessage = "Something went wrong") => {
    const status = getErrorStatus(err);
    const code = err?.response?.data?.code ?? err?.code ?? null;
    const transient = isTransientUnavailableError(err);
    const message = getApiErrorMessage(err, fallbackMessage);

    const apiError = new Error(message);
    apiError.status = status;
    apiError.code = code;
    apiError.isServiceUnavailable = transient;
    if (err?.response) {
        apiError.response = err.response;
    }
    return apiError;
};

export const rehydrateAuthSession = async ({
    token,
    fetchUser,
    dispatch,
    actions,
    storage,
}) => {
    if (!token) {
        return { status: "unauthenticated" };
    }

    try {
        const data = await fetchUser();
        dispatch(actions.getUserSuccess(data));
        return { status: "authenticated", data };
    } catch (err) {
        const normalized = normalizeApiError(err, "Session expired. Please log in again.");
        if (isTransientUnavailableError(normalized)) {
            dispatch(actions.getUserUnavailable(normalized.message));
            return { status: "unavailable", error: normalized };
        }

        storage?.removeItem?.("token");
        dispatch(actions.getUserFail("Session expired. Please log in again."));
        return { status: "invalid_session", error: normalized };
    }
};
