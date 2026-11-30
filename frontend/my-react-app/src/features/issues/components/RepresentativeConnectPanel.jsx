import { useCallback, useEffect, useMemo, useState } from "react";
import {
    createIssueWhatsAppShare,
    getIssueRepresentativeConnect,
    getIssueRepresentativeNotifications,
    revokeIssueShare,
    sendIssueRepresentativeEmails,
} from "../services/issue.service";

const SHARE_FIELDS = [
    ["title", "Complaint title"],
    ["description", "Description"],
    ["category", "Issue category"],
    ["location", "Text location"],
    ["status", "Complaint status"],
    ["image", "ImageKit image URL"],
];

export default function RepresentativeConnectPanel({ issue, onClose }) {
    const [mapping, setMapping] = useState(null);
    const [notifications, setNotifications] = useState([]);
    const [selectedIds, setSelectedIds] = useState([]);
    const [consentedFields, setConsentedFields] = useState([]);
    const [consentConfirmed, setConsentConfirmed] = useState(false);
    const [loading, setLoading] = useState(true);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState("");
    const [emailResults, setEmailResults] = useState([]);
    const [whatsappResult, setWhatsappResult] = useState(null);

    const loadHistory = useCallback(async () => {
        const history = await getIssueRepresentativeNotifications(issue._id);
        setNotifications(history.notifications || []);
    }, [issue._id]);

    const refreshHistory = async () => {
        try {
            await loadHistory();
        } catch {
            setError("The operation completed, but escalation history could not be refreshed.");
        }
    };

    useEffect(() => {
        let mounted = true;
        Promise.all([
            getIssueRepresentativeConnect(issue._id),
            getIssueRepresentativeNotifications(issue._id),
        ])
            .then(([connectData, history]) => {
                if (!mounted) return;
                setMapping(connectData);
                setNotifications(history.notifications || []);
            })
            .catch((requestError) => {
                if (mounted) setError(requestError.message);
            })
            .finally(() => {
                if (mounted) setLoading(false);
            });
        return () => { mounted = false; };
    }, [issue._id]);

    const representatives = useMemo(
        () => (mapping?.matches || []).flatMap((group) => group.representatives || []),
        [mapping]
    );
    const selectedRepresentatives = representatives.filter((representative) =>
        selectedIds.includes(String(representative.id))
    );
    const canShare = consentConfirmed && consentedFields.length > 0;
    const canEmail = canShare &&
        selectedRepresentatives.length > 0 &&
        selectedRepresentatives.every((representative) =>
            representative.officialContacts.some((contact) => contact.type === "email")
        );

    const toggleRepresentative = (id) => {
        const normalizedId = String(id);
        setSelectedIds((current) => current.includes(normalizedId)
            ? current.filter((value) => value !== normalizedId)
            : [...current, normalizedId]);
    };

    const toggleField = (field) => {
        setConsentedFields((current) => current.includes(field)
            ? current.filter((value) => value !== field)
            : [...current, field]);
    };

    const sendEmails = async () => {
        setSending(true);
        setError("");
        setEmailResults([]);
        try {
            const result = await sendIssueRepresentativeEmails(issue._id, {
                representativeIds: selectedIds,
                consent: { confirmed: consentConfirmed, fields: consentedFields },
            });
            setEmailResults(result.results || []);
            await refreshHistory();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSending(false);
        }
    };

    const prepareWhatsApp = async (representativeId) => {
        setSending(true);
        setError("");
        setWhatsappResult(null);
        try {
            const result = await createIssueWhatsAppShare(issue._id, {
                representativeId,
                consent: { confirmed: consentConfirmed, fields: consentedFields },
            });
            setWhatsappResult(result);
            await refreshHistory();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSending(false);
        }
    };

    const revokeShare = async (shareId) => {
        setSending(true);
        setError("");
        try {
            await revokeIssueShare(issue._id, shareId);
            await refreshHistory();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSending(false);
        }
    };

    return (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/60 p-3 sm:p-6">
            <section
                role="dialog"
                aria-modal="true"
                aria-labelledby={`representative-connect-title-${issue._id}`}
                className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl sm:p-7"
            >
                <div className="flex items-start justify-between gap-4">
                    <div>
                        <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">Representative Connect</p>
                        <h2 id={`representative-connect-title-${issue._id}`} className="mt-1 text-xl font-bold text-slate-900">
                            {issue.title}
                        </h2>
                        <p className="mt-1 text-sm text-slate-500">Choose what to share; nothing is sent without your confirmation.</p>
                    </div>
                    <button type="button" onClick={onClose} aria-label="Close representative connect" className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100">
                        ×
                    </button>
                </div>

                {error && <p role="alert" className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}

                <section className="mt-5">
                    <h3 className="font-semibold text-slate-900">Location match</h3>
                    {loading ? (
                        <p className="mt-2 text-sm text-slate-500">Checking available jurisdiction boundaries…</p>
                    ) : (
                        <>
                            {mapping?.warnings?.length > 0 && (
                                <ul className="mt-2 space-y-1">
                                    {mapping.warnings.map((warning, index) => (
                                        <li key={`${warning.code}-${warning.jurisdictionKind}-${index}`} className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                                            {warning.message}
                                        </li>
                                    ))}
                                </ul>
                            )}
                            {(mapping?.matches || []).map((group) => (
                                <div key={group.kind} className="mt-3 rounded-xl border border-slate-200 p-3">
                                    <div className="flex items-center justify-between gap-3">
                                        <h4 className="font-semibold capitalize text-slate-800">{group.kind}</h4>
                                        <span className="text-xs text-slate-500">{group.status}</span>
                                    </div>
                                    {group.jurisdictions?.map((jurisdiction) => (
                                        <p key={jurisdiction._id} className="mt-1 text-xs text-slate-500">
                                            {jurisdiction.name} ({jurisdiction.code})
                                        </p>
                                    ))}
                                    {group.representatives?.map((representative) => {
                                        const hasEmail = representative.officialContacts.some((contact) => contact.type === "email");
                                        const hasPhone = representative.officialContacts.some((contact) => contact.type === "phone");
                                        return (
                                            <div key={representative.id} className="mt-3 flex flex-col gap-2 rounded-lg bg-slate-50 p-3 sm:flex-row sm:items-center sm:justify-between">
                                                <label className="flex items-start gap-2">
                                                    <input
                                                        type="checkbox"
                                                        checked={selectedIds.includes(String(representative.id))}
                                                        onChange={() => toggleRepresentative(representative.id)}
                                                        className="mt-1"
                                                    />
                                                    <span>
                                                        <span className="block text-sm font-semibold text-slate-900">{representative.name}</span>
                                                        <span className="block text-xs text-slate-600">{representative.officeType}{representative.officialTitle ? ` · ${representative.officialTitle}` : ""}</span>
                                                        <span className="block text-xs text-slate-500">
                                                            Verified email: {hasEmail ? "available" : "not available"} · WhatsApp number: {hasPhone ? "available" : "not available"}
                                                        </span>
                                                    </span>
                                                </label>
                                                {hasPhone && (
                                                    <button
                                                        type="button"
                                                        disabled={!canShare || sending}
                                                        onClick={() => prepareWhatsApp(representative.id)}
                                                        className="rounded-lg border border-emerald-300 px-3 py-2 text-xs font-semibold text-emerald-800 disabled:opacity-40"
                                                    >
                                                        Prepare WhatsApp share
                                                    </button>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            ))}
                        </>
                    )}
                </section>

                <section className="mt-5 rounded-xl border border-slate-200 p-4">
                    <h3 className="font-semibold text-slate-900">Consent to share</h3>
                    <p className="mt-1 text-sm text-slate-600">
                        Select only the complaint information you want to disclose. Your name, email, and account details are not included.
                    </p>
                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {SHARE_FIELDS.map(([field, label]) => (
                            <label key={field} className="flex items-center gap-2 text-sm text-slate-700">
                                <input
                                    type="checkbox"
                                    checked={consentedFields.includes(field)}
                                    disabled={field === "image" && !issue.image}
                                    onChange={() => toggleField(field)}
                                />
                                {label}
                                {field === "image" && !issue.image && <span className="text-xs text-slate-400">(none attached)</span>}
                            </label>
                        ))}
                    </div>
                    <label className="mt-4 flex items-start gap-2 border-t border-slate-100 pt-3 text-sm text-slate-800">
                        <input
                            type="checkbox"
                            checked={consentConfirmed}
                            onChange={(event) => setConsentConfirmed(event.target.checked)}
                            className="mt-1"
                        />
                        <span>I confirm that FixNear may share the selected fields with the selected verified official(s) using the chosen channel.</span>
                    </label>
                    <button
                        type="button"
                        disabled={!canEmail || sending}
                        onClick={sendEmails}
                        className="mt-4 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {sending ? "Processing…" : "Send selected complaints by email"}
                    </button>
                    {selectedRepresentatives.some((representative) =>
                        !representative.officialContacts.some((contact) => contact.type === "email")
                    ) && (
                        <p className="mt-2 text-xs text-amber-800">Remove selected representatives without a verified email before sending email notifications.</p>
                    )}
                </section>

                {whatsappResult && (
                    <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                        <p className="text-sm font-semibold text-emerald-900">{whatsappResult.message}</p>
                        <p className="mt-1 break-all text-xs text-emerald-800">Status: Link generated only; delivery is unknown.</p>
                        <a
                            href={whatsappResult.whatsappUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-3 inline-block rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white"
                        >
                            Open WhatsApp
                        </a>
                    </div>
                )}

                {emailResults.length > 0 && (
                    <div className="mt-4 rounded-xl border border-slate-200 p-4">
                        <h3 className="font-semibold text-slate-900">Email delivery attempts</h3>
                        <ul className="mt-2 space-y-1 text-sm">
                            {emailResults.map((result) => (
                                <li key={result.notificationId}>
                                    {result.representativeName}: <strong>{result.deliveryStatus}</strong>
                                </li>
                            ))}
                        </ul>
                        {emailResults.some((result) => result.deliveryStatus === "pending") && (
                            <p className="mt-2 text-xs font-medium text-amber-800">
                                A pending outcome could not be confirmed. Check escalation history before retrying.
                            </p>
                        )}
                        <p className="mt-2 text-xs text-slate-500">“Sent” confirms Gmail accepted the email, not that it was read or acknowledged.</p>
                    </div>
                )}

                <section className="mt-5 border-t border-slate-100 pt-4">
                    <h3 className="font-semibold text-slate-900">Escalation history</h3>
                    {notifications.length === 0 ? (
                        <p className="mt-2 text-sm text-slate-500">No representative notifications or share links yet.</p>
                    ) : (
                        <ul className="mt-2 space-y-2">
                            {notifications.map((notification) => (
                                <li key={notification._id} className="rounded-lg bg-slate-50 p-3 text-sm">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span>
                                            <strong>{notification.representativeId?.name || "Representative"}</strong>
                                            {" · "}{notification.channel}: {notification.deliveryStatus}
                                            <span className="block text-xs text-slate-500">
                                                Response: {notification.responseStatus === "none" ? "No response recorded" : notification.responseStatus}
                                            </span>
                                        </span>
                                        {notification.channel === "whatsapp" &&
                                            notification.shareId &&
                                            notification.canRevokeShare && (
                                                <button
                                                    type="button"
                                                    disabled={sending}
                                                    onClick={() => revokeShare(notification.shareId._id)}
                                                    className="rounded border border-rose-200 px-2 py-1 text-xs font-semibold text-rose-700 disabled:opacity-50"
                                                >
                                                    Revoke share link
                                                </button>
                                            )}
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </section>
        </div>
    );
}
