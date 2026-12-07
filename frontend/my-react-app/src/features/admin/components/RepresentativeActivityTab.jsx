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
        <section className="space-y-5 min-w-0">
            <header>
                <h2 className="text-lg sm:text-xl font-bold text-slate-900">Representative activity</h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-600">
                    Delivery and representative response are tracked separately. “Sent” means Gmail accepted the email; a generated WhatsApp link does not confirm delivery.
                </p>
            </header>

            {error && <ErrorBanner message={error} />}

            <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-3.5 sm:p-4 shadow-sm sm:grid-cols-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end">
                <label className="flex flex-col gap-1.5 min-w-0 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    <span>Delivery</span>
                    <div className="relative">
                        <select
                            value={deliveryStatus}
                            onChange={(event) => setDeliveryStatus(event.target.value)}
                            className="w-full min-w-0 appearance-none truncate rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white pl-3.5 pr-9 py-2 text-sm font-normal normal-case tracking-normal text-slate-800 shadow-2xs transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 cursor-pointer"
                        >
                            {DELIVERY_STATUSES.map((status) => (
                                <option key={status.value} value={status.value}>{status.label}</option>
                            ))}
                        </select>
                        <svg
                            className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                        >
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                        </svg>
                    </div>
                </label>
                <label className="flex flex-col gap-1.5 min-w-0 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    <span>Response</span>
                    <div className="relative">
                        <select
                            value={responseStatus}
                            onChange={(event) => setResponseStatus(event.target.value)}
                            className="w-full min-w-0 appearance-none truncate rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white pl-3.5 pr-9 py-2 text-sm font-normal normal-case tracking-normal text-slate-800 shadow-2xs transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 cursor-pointer"
                        >
                            <option value="">All response statuses</option>
                            {RESPONSE_STATUSES.map((status) => (
                                <option key={status.value} value={status.value}>{status.label}</option>
                            ))}
                        </select>
                        <svg
                            className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                        >
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                        </svg>
                    </div>
                </label>
                <button
                    type="button"
                    onClick={() => load()}
                    disabled={loading}
                    className="w-full sm:col-span-2 md:col-span-1 md:w-auto shrink-0 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-4 py-2 text-sm font-semibold text-slate-700 shadow-2xs transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {loading ? "Refreshing…" : "Refresh"}
                </button>
            </div>

            {loading ? (
                <Spinner />
            ) : notifications.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 sm:p-8 text-center text-sm text-slate-500">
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
                                className="grid grid-cols-1 gap-3.5 rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.2fr)] lg:items-center"
                            >
                                <div className="min-w-0">
                                    <h3 className="break-words sm:truncate font-semibold text-slate-900">
                                        {issue?.title || "Issue unavailable"}
                                    </h3>
                                    <p className="mt-1 text-sm text-slate-600 break-words">
                                        {representative?.name || "Representative unavailable"}
                                        {representative?.officialTitle ? ` · ${representative.officialTitle}` : ""}
                                    </p>
                                    <p className="mt-1 text-xs text-slate-500">
                                        {issue?.status ? `Issue: ${issue.status} · ` : ""}
                                        {new Date(notification.createdAt).toLocaleString()}
                                    </p>
                                </div>

                                <div className="min-w-0 text-sm border-t border-slate-100 pt-3 lg:border-t-0 lg:pt-0">
                                    <p className="text-slate-700 font-medium break-words">
                                        {notification.channel === "whatsapp" ? "WhatsApp" : "Email"}
                                        {" · "}{deliveryLabel(notification.deliveryStatus)}
                                    </p>
                                    {notification.errorCode && (
                                        <p className="mt-1 text-xs text-rose-700 break-words">Failure: {notification.errorCode}</p>
                                    )}
                                    <p className="mt-1 text-xs text-slate-500 break-words">
                                        Response: {responseLabel(notification.responseStatus)}
                                        {notification.responseUpdatedAt
                                            ? ` · ${new Date(notification.responseUpdatedAt).toLocaleString()}`
                                            : ""}
                                        {notification.responseUpdatedBy?.name
                                            ? ` · recorded by ${notification.responseUpdatedBy.name}`
                                            : ""}
                                    </p>
                                </div>

                                <div className="flex flex-col sm:flex-row sm:items-center gap-2 border-t border-slate-100 pt-3 lg:border-t-0 lg:pt-0">
                                    <label className="sr-only" htmlFor={`response-${notification._id}`}>
                                        Representative response status
                                    </label>
                                    <div className="relative w-full min-w-0 sm:flex-1">
                                        <select
                                            id={`response-${notification._id}`}
                                            value={selectedStatus}
                                            onChange={(event) => setDraftStatuses((current) => ({
                                                ...current,
                                                [notification._id]: event.target.value,
                                            }))}
                                            className="w-full min-w-0 appearance-none truncate rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white pl-3.5 pr-9 py-2 text-sm text-slate-800 transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 cursor-pointer"
                                        >
                                            {RESPONSE_STATUSES.map((status) => (
                                                <option key={status.value} value={status.value}>{status.label}</option>
                                            ))}
                                        </select>
                                        <svg
                                            className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                        >
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                                        </svg>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => saveResponse(notification)}
                                        disabled={updatingId === notification._id || selectedStatus === notification.responseStatus}
                                        className="w-full sm:w-auto shrink-0 rounded-xl bg-emerald-700 hover:bg-emerald-800 px-3.5 py-2 text-sm font-semibold text-white transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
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
