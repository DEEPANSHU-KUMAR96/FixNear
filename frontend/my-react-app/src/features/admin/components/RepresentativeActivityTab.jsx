import { useCallback, useEffect, useState } from "react";
import ErrorBanner from "./ErrorBanner";
import Spinner from "./Spinner";
import {
    getAdminRepresentativeNotifications,
    updateAdminRepresentativeResponse,
} from "../services/admin.service";

const RESPONSE_STATUSES = [
    { value: "none", label: "No response recorded" },
    { value: "acknowledged", label: "Acknowledged" },
    { value: "action_reported", label: "Action reported" },
    { value: "resolution_verified", label: "Resolution verified" },
];

const DELIVERY_STATUSES = [
    { value: "", label: "All delivery statuses" },
    { value: "pending", label: "Pending" },
    { value: "sent", label: "Sent" },
    { value: "failed", label: "Failed" },
    { value: "link_generated", label: "WhatsApp link generated" },
];

const responseLabel = (status) =>
    RESPONSE_STATUSES.find((item) => item.value === status)?.label || status;

const deliveryLabel = (status) =>
    DELIVERY_STATUSES.find((item) => item.value === status)?.label || status;

export default function RepresentativeActivityTab() {
    const [notifications, setNotifications] = useState([]);
    const [draftStatuses, setDraftStatuses] = useState({});
    const [deliveryStatus, setDeliveryStatus] = useState("");
    const [responseStatus, setResponseStatus] = useState("");
    const [loading, setLoading] = useState(true);
    const [updatingId, setUpdatingId] = useState("");
    const [error, setError] = useState("");

    const load = useCallback(async (isActive = () => true) => {
        if (isActive()) {
            setLoading(true);
            setError("");
        }
        try {
            const filters = { limit: 100 };
            if (deliveryStatus) filters.deliveryStatus = deliveryStatus;
            if (responseStatus) filters.responseStatus = responseStatus;
            const result = await getAdminRepresentativeNotifications(filters);
            if (isActive()) {
                setNotifications(result.notifications || []);
                setDraftStatuses({});
            }
        } catch (requestError) {
            if (isActive()) setError(requestError.message);
        } finally {
            if (isActive()) setLoading(false);
        }
    }, [deliveryStatus, responseStatus]);

    useEffect(() => {
        let active = true;
        Promise.resolve().then(() => load(() => active));
        return () => { active = false; };
    }, [load]);

    const saveResponse = async (notification) => {
        const nextStatus = draftStatuses[notification._id] ?? notification.responseStatus;
        if (nextStatus === notification.responseStatus) return;
        setUpdatingId(notification._id);
        setError("");
        try {
            const result = await updateAdminRepresentativeResponse(notification._id, nextStatus);
            setNotifications((current) =>
                current.map((item) => item._id === notification._id ? result.notification : item)
            );
            setDraftStatuses((current) => {
                const next = { ...current };
                delete next[notification._id];
                return next;
            });
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setUpdatingId("");
        }
    };

    return (
        <section className="space-y-5">
            <header>
                <h2 className="text-xl font-bold text-slate-900">Representative activity</h2>
                <p className="mt-1 text-sm text-slate-600">
                    Delivery and representative response are tracked separately. “Sent” means Gmail accepted the email; a generated WhatsApp link does not confirm delivery.
                </p>
            </header>

            {error && <ErrorBanner message={error} />}

            <div className="flex flex-wrap gap-3">
                <label className="text-sm font-medium text-slate-700">
                    Delivery
                    <select
                        value={deliveryStatus}
                        onChange={(event) => setDeliveryStatus(event.target.value)}
                        className="ml-2 rounded-lg border border-slate-300 bg-white px-3 py-2"
                    >
                        {DELIVERY_STATUSES.map((status) => (
                            <option key={status.value} value={status.value}>{status.label}</option>
                        ))}
                    </select>
                </label>
                <label className="text-sm font-medium text-slate-700">
                    Response
                    <select
                        value={responseStatus}
                        onChange={(event) => setResponseStatus(event.target.value)}
                        className="ml-2 rounded-lg border border-slate-300 bg-white px-3 py-2"
                    >
                        <option value="">All response statuses</option>
                        {RESPONSE_STATUSES.map((status) => (
                            <option key={status.value} value={status.value}>{status.label}</option>
                        ))}
                    </select>
                </label>
                <button
                    type="button"
                    onClick={load}
                    disabled={loading}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50"
                >
                    Refresh
                </button>
            </div>

            {loading ? (
                <Spinner />
            ) : notifications.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
                    No representative activity matches these filters.
                </div>
            ) : (
                <div className="space-y-3">
                    {notifications.map((notification) => {
                        const selectedStatus = draftStatuses[notification._id] ?? notification.responseStatus;
                        const issue = notification.issueId;
                        const representative = notification.representativeId;
                        return (
                            <article
                                key={notification._id}
                                className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.2fr)] lg:items-center"
                            >
                                <div className="min-w-0">
                                    <h3 className="truncate font-semibold text-slate-900">
                                        {issue?.title || "Issue unavailable"}
                                    </h3>
                                    <p className="mt-1 text-sm text-slate-600">
                                        {representative?.name || "Representative unavailable"}
                                        {representative?.officialTitle ? ` · ${representative.officialTitle}` : ""}
                                    </p>
                                    <p className="mt-1 text-xs text-slate-500">
                                        {issue?.status ? `Issue: ${issue.status} · ` : ""}
                                        {new Date(notification.createdAt).toLocaleString()}
                                    </p>
                                </div>

                                <div className="text-sm">
                                    <p className="text-slate-700">
                                        {notification.channel === "whatsapp" ? "WhatsApp" : "Email"}
                                        {" · "}{deliveryLabel(notification.deliveryStatus)}
                                    </p>
                                    {notification.errorCode && (
                                        <p className="mt-1 text-xs text-rose-700">Failure: {notification.errorCode}</p>
                                    )}
                                    <p className="mt-1 text-xs text-slate-500">
                                        Response: {responseLabel(notification.responseStatus)}
                                        {notification.responseUpdatedAt
                                            ? ` · ${new Date(notification.responseUpdatedAt).toLocaleString()}`
                                            : ""}
                                        {notification.responseUpdatedBy?.name
                                            ? ` · recorded by ${notification.responseUpdatedBy.name}`
                                            : ""}
                                    </p>
                                </div>

                                <div className="flex flex-wrap items-center gap-2">
                                    <label className="sr-only" htmlFor={`response-${notification._id}`}>
                                        Representative response status
                                    </label>
                                    <select
                                        id={`response-${notification._id}`}
                                        value={selectedStatus}
                                        onChange={(event) => setDraftStatuses((current) => ({
                                            ...current,
                                            [notification._id]: event.target.value,
                                        }))}
                                        className="min-w-44 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                                    >
                                        {RESPONSE_STATUSES.map((status) => (
                                            <option key={status.value} value={status.value}>{status.label}</option>
                                        ))}
                                    </select>
                                    <button
                                        type="button"
                                        onClick={() => saveResponse(notification)}
                                        disabled={updatingId === notification._id || selectedStatus === notification.responseStatus}
                                        className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        {updatingId === notification._id ? "Saving…" : "Save response"}
                                    </button>
                                </div>
                            </article>
                        );
                    })}
                    <p className="text-xs text-slate-500">Showing at most the 100 most recent matching records.</p>
                </div>
            )}
        </section>
    );
}
