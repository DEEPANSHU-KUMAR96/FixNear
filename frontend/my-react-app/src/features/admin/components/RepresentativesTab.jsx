import { useCallback, useEffect, useState } from "react";
import ErrorBanner from "./ErrorBanner";
import Spinner from "./Spinner";
import {
    addAdminRepresentativeContact,
    createAdminRepresentative,
    getAdminJurisdictions,
    getAdminRepresentatives,
    removeAdminRepresentativeContact,
    setAdminRepresentativeStatus,
    updateAdminRepresentative,
    verifyAdminRepresentative,
    verifyAdminRepresentativeContact,
} from "../services/admin.service";

const OFFICE_TYPES = [
    "Ward Councillor",
    "MLA",
    "MP",
    "Municipal Officer",
    "Department Officer",
];

const EMPTY_FORM = {
    name: "",
    officeType: OFFICE_TYPES[0],
    officialTitle: "",
    party: "",
    jurisdictionIds: [],
    departments: "",
};

const INPUT_CLS =
    "mt-1.5 w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2 text-sm text-slate-800 placeholder:text-slate-400 shadow-2xs transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20";

const SELECT_CLS =
    "w-full min-w-0 appearance-none truncate rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white pl-3.5 pr-9 py-2 text-sm text-slate-800 shadow-2xs transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 cursor-pointer";

const VERIFICATION_BADGE = {
    verified: "border-emerald-200 bg-emerald-50 text-emerald-700",
    unverified: "border-amber-200 bg-amber-50 text-amber-700",
};

const PROFILE_BADGE = {
    active: "border-sky-200 bg-sky-50 text-sky-700",
    suspended: "border-rose-200 bg-rose-50 text-rose-700",
};

export default function RepresentativesTab() {
    const [representatives, setRepresentatives] = useState([]);
    const [jurisdictions, setJurisdictions] = useState([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [form, setForm] = useState(EMPTY_FORM);
    const [editingId, setEditingId] = useState("");
    const [selectedId, setSelectedId] = useState("");
    const [sourceLabel, setSourceLabel] = useState("");
    const [sourceUrl, setSourceUrl] = useState("");
    const [contactType, setContactType] = useState("email");
    const [contactValue, setContactValue] = useState("");

    const load = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
            const [representativeData, jurisdictionData] = await Promise.all([
                getAdminRepresentatives(),
                getAdminJurisdictions(),
            ]);
            setRepresentatives(representativeData.representatives || []);
            setJurisdictions(jurisdictionData.jurisdictions || []);
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        let mounted = true;
        Promise.resolve().then(() => {
            if (mounted) load();
        });
        return () => { mounted = false; };
    }, [load]);

    const resetForm = () => {
        setForm(EMPTY_FORM);
        setEditingId("");
    };

    const submit = async (event) => {
        event.preventDefault();
        setSaving(true);
        setError("");
        const payload = {
            name: form.name.trim(),
            officeType: form.officeType,
            officialTitle: form.officialTitle.trim(),
            party: form.party.trim(),
            jurisdictionIds: form.jurisdictionIds,
            departmentAssociations: form.departments
                .split(",")
                .map((name) => name.trim())
                .filter(Boolean)
                .map((name) => ({ name, categories: [] })),
        };
        try {
            if (editingId) {
                await updateAdminRepresentative(editingId, payload);
            } else {
                await createAdminRepresentative(payload);
            }
            resetForm();
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const beginEdit = (representative) => {
        setEditingId(representative._id);
        setSelectedId(representative._id);
        setForm({
            name: representative.name || "",
            officeType: representative.officeType,
            officialTitle: representative.officialTitle || "",
            party: representative.party || "",
            jurisdictionIds: (representative.jurisdictionIds || []).map((item) =>
                typeof item === "string" ? item : item._id
            ),
            departments: (representative.departmentAssociations || [])
                .map((item) => item.name)
                .join(", "),
        });
    };

    const verify = async (representativeId) => {
        setError("");
        setSaving(true);
        try {
            await verifyAdminRepresentative(representativeId, {
                label: sourceLabel,
                url: sourceUrl,
            });
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const changeStatus = async (representative) => {
        const suspended = representative.status !== "suspended";
        const reason = suspended
            ? window.prompt("Why is this representative being suspended?")
            : "";
        if (suspended && !reason?.trim()) return;
        setSaving(true);
        setError("");
        try {
            await setAdminRepresentativeStatus(representative._id, suspended, reason.trim());
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const addContact = async (representativeId) => {
        setError("");
        setSaving(true);
        try {
            await addAdminRepresentativeContact(representativeId, {
                type: contactType,
                value: contactValue,
            });
            setContactValue("");
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const verifyContact = async (representativeId, contactId) => {
        setError("");
        setSaving(true);
        try {
            await verifyAdminRepresentativeContact(representativeId, contactId, {
                label: sourceLabel,
                url: sourceUrl,
            });
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const removeContact = async (representativeId, contactId) => {
        if (!window.confirm("Remove this official contact? The representative profile will need reverification.")) return;
        setError("");
        setSaving(true);
        try {
            await removeAdminRepresentativeContact(representativeId, contactId);
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const toggleJurisdiction = (id) => {
        setForm((current) => ({
            ...current,
            jurisdictionIds: current.jurisdictionIds.includes(id)
                ? current.jurisdictionIds.filter((item) => item !== id)
                : [...current.jurisdictionIds, id],
        }));
    };

    return (
        <div className="space-y-5 min-w-0">
            <ErrorBanner message={error} />

            <section className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-6 shadow-xs">
                <div className="flex flex-col gap-1">
                    <h2 className="text-base sm:text-lg font-bold text-slate-900">
                        {editingId ? "Edit representative" : "Add representative"}
                    </h2>
                    <p className="text-xs sm:text-sm text-slate-500">
                        New profiles are unverified and cannot be used for citizen notifications until an admin verifies them.
                    </p>
                </div>
                <form onSubmit={submit} className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Name
                        <input
                            required
                            maxLength={160}
                            value={form.name}
                            onChange={(event) => setForm({ ...form, name: event.target.value })}
                            placeholder="Enter representative name"
                            className={INPUT_CLS}
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Office type
                        <div className="relative mt-1.5">
                            <select
                                value={form.officeType}
                                onChange={(event) => setForm({ ...form, officeType: event.target.value })}
                                className={SELECT_CLS}
                            >
                                {OFFICE_TYPES.map((type) => <option key={type}>{type}</option>)}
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
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Official title
                        <input
                            maxLength={160}
                            value={form.officialTitle}
                            onChange={(event) => setForm({ ...form, officialTitle: event.target.value })}
                            placeholder="e.g. Ward Councillor"
                            className={INPUT_CLS}
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Party (optional)
                        <input
                            maxLength={120}
                            value={form.party}
                            onChange={(event) => setForm({ ...form, party: event.target.value })}
                            placeholder="Optional"
                            className={INPUT_CLS}
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700 md:col-span-2">
                        Department associations (comma-separated)
                        <input
                            value={form.departments}
                            onChange={(event) => setForm({ ...form, departments: event.target.value })}
                            placeholder="For example: Public Works, Water"
                            className={INPUT_CLS}
                        />
                    </label>
                    <fieldset className="min-w-0 md:col-span-2">
                        <legend className="text-sm font-medium text-slate-700">Jurisdictions</legend>
                        <div className="mt-2 grid grid-cols-1 gap-2 sm:flex sm:flex-wrap">
                            {jurisdictions.length === 0 ? (
                                <span className="text-sm text-amber-700">No jurisdictions imported yet.</span>
                            ) : jurisdictions.map((jurisdiction) => {
                                const selected = form.jurisdictionIds.includes(jurisdiction._id);
                                return (
                                    <label
                                        key={jurisdiction._id}
                                        className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2 text-xs sm:text-sm font-medium transition cursor-pointer ${
                                            selected
                                                ? "border-emerald-500 bg-emerald-50/70 text-emerald-900"
                                                : "border-slate-200 bg-slate-50/50 text-slate-700 hover:border-slate-300 hover:bg-slate-50"
                                        }`}
                                    >
                                        <input
                                            type="checkbox"
                                            checked={selected}
                                            onChange={() => toggleJurisdiction(jurisdiction._id)}
                                            className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer shrink-0"
                                        />
                                        <span className="break-words">
                                            {jurisdiction.name} ({jurisdiction.kind}; {jurisdiction.status})
                                        </span>
                                    </label>
                                );
                            })}
                        </div>
                    </fieldset>
                    <div className="flex flex-col sm:flex-row gap-2 md:col-span-2 pt-1">
                        <button
                            disabled={saving}
                            className="w-full sm:w-auto rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-emerald-700 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {saving ? "Saving…" : editingId ? "Save changes" : "Create profile"}
                        </button>
                        {editingId && (
                            <button
                                type="button"
                                onClick={resetForm}
                                className="w-full sm:w-auto rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-5 py-2.5 text-sm font-semibold text-slate-700 transition cursor-pointer"
                            >
                                Cancel edit
                            </button>
                        )}
                    </div>
                </form>
            </section>

            <section className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-6 shadow-xs">
                <h2 className="text-base sm:text-lg font-bold text-slate-900">Official source for verification</h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-500">
                    Verification is admin-only. Use an official HTTPS source; contact details are verified separately.
                </p>
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Source title
                        <input
                            value={sourceLabel}
                            onChange={(event) => setSourceLabel(event.target.value)}
                            placeholder="Source title"
                            maxLength={160}
                            className={INPUT_CLS}
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Official source URL
                        <input
                            value={sourceUrl}
                            onChange={(event) => setSourceUrl(event.target.value)}
                            placeholder="https://official-source.example"
                            maxLength={2048}
                            className={INPUT_CLS}
                        />
                    </label>
                </div>
            </section>

            <section className="space-y-3 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                    <h2 className="text-base sm:text-lg font-bold text-slate-900">Representative directory</h2>
                    <span className="text-xs font-medium text-slate-500">
                        {representatives.length} {representatives.length === 1 ? "profile" : "profiles"}
                    </span>
                </div>
                {loading ? <Spinner /> : representatives.length === 0 ? (
                    <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 sm:p-8 text-center text-sm text-slate-500">
                        No representatives have been added. No sample profiles are preloaded.
                    </p>
                ) : representatives.map((representative) => {
                    const isVerified = representative.verificationStatus === "verified";
                    const isSuspended = representative.status === "suspended";
                    const isContactsOpen = selectedId === representative._id;
                    return (
                        <article
                            key={representative._id}
                            className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-5 shadow-xs transition hover:border-slate-300/80"
                        >
                            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                                <div className="min-w-0 space-y-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <h3 className="text-base font-bold text-slate-900 break-words">
                                            {representative.name}
                                        </h3>
                                        <span
                                            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                                                VERIFICATION_BADGE[representative.verificationStatus] || "border-slate-200 bg-slate-100 text-slate-700"
                                            }`}
                                        >
                                            {representative.verificationStatus}
                                        </span>
                                        <span
                                            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                                                PROFILE_BADGE[representative.status] || "border-slate-200 bg-slate-100 text-slate-700"
                                            }`}
                                        >
                                            {representative.status}
                                        </span>
                                    </div>

                                    <p className="text-sm font-medium text-slate-600 break-words">
                                        {representative.officeType}
                                        {representative.officialTitle ? ` · ${representative.officialTitle}` : ""}
                                        {representative.party ? ` · ${representative.party}` : ""}
                                    </p>

                                    <p className="text-xs text-slate-500 break-words">
                                        <span className="font-semibold text-slate-600">Jurisdictions:</span>{" "}
                                        {(representative.jurisdictionIds || [])
                                            .map((item) => typeof item === "string" ? item : `${item.name} (${item.kind})`)
                                            .join(", ") || "None"}
                                    </p>

                                    {representative.verificationSource && (
                                        <div>
                                            <a
                                                href={representative.verificationSource.url}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 underline hover:text-blue-800 break-all cursor-pointer"
                                            >
                                                Verified from {representative.verificationSource.label}
                                            </a>
                                        </div>
                                    )}
                                </div>

                                <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap lg:justify-end shrink-0">
                                    <button
                                        type="button"
                                        onClick={() => beginEdit(representative)}
                                        className="rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-3.5 py-2 text-xs sm:text-sm font-semibold text-slate-700 transition cursor-pointer"
                                    >
                                        Edit
                                    </button>
                                    <button
                                        type="button"
                                        disabled={saving || isVerified}
                                        onClick={() => verify(representative._id)}
                                        className="rounded-xl border border-emerald-200 bg-emerald-50/70 hover:bg-emerald-100/80 px-3.5 py-2 text-xs sm:text-sm font-semibold text-emerald-800 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        Verify profile
                                    </button>
                                    <button
                                        type="button"
                                        disabled={saving}
                                        onClick={() => changeStatus(representative)}
                                        className="rounded-xl border border-rose-200 bg-rose-50/60 hover:bg-rose-100/80 px-3.5 py-2 text-xs sm:text-sm font-semibold text-rose-700 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                        {isSuspended ? "Reactivate" : "Suspend"}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setSelectedId(isContactsOpen ? "" : representative._id)}
                                        className={`rounded-xl border px-3.5 py-2 text-xs sm:text-sm font-semibold transition cursor-pointer ${
                                            isContactsOpen
                                                ? "border-slate-800 bg-slate-800 text-white"
                                                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                                        }`}
                                    >
                                        Contacts
                                    </button>
                                </div>
                            </div>

                            {isContactsOpen && (
                                <div className="mt-4 border-t border-slate-100 pt-4">
                                    <form
                                        className="grid grid-cols-1 gap-2.5 sm:grid-cols-[170px_minmax(0,1fr)_auto] sm:items-center"
                                        onSubmit={(event) => {
                                            event.preventDefault();
                                            addContact(representative._id);
                                        }}
                                    >
                                        <div className="relative min-w-0">
                                            <select
                                                value={contactType}
                                                onChange={(event) => setContactType(event.target.value)}
                                                className={SELECT_CLS}
                                            >
                                                <option value="email">Official email</option>
                                                <option value="phone">Official phone</option>
                                                <option value="website">Official website</option>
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
                                        <input
                                            required
                                            value={contactValue}
                                            onChange={(event) => setContactValue(event.target.value)}
                                            placeholder="Contact value"
                                            className="w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2 text-sm text-slate-800 placeholder:text-slate-400 transition focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                                        />
                                        <button
                                            disabled={saving}
                                            className="w-full sm:w-auto shrink-0 rounded-xl bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-semibold text-white transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            Add unverified contact
                                        </button>
                                    </form>

                                    {(representative.officialContacts || []).length === 0 ? (
                                        <p className="mt-3 text-sm text-slate-500">No official contacts added.</p>
                                    ) : (
                                        <ul className="mt-3 space-y-2">
                                            {representative.officialContacts.map((contact) => (
                                                <li
                                                    key={contact._id}
                                                    className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between rounded-xl border border-slate-200/80 bg-slate-50/80 px-3.5 py-2.5 text-sm"
                                                >
                                                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                                                        <span className="rounded-md bg-slate-200/70 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-700 shrink-0">
                                                            {contact.type}
                                                        </span>
                                                        <span className="font-medium text-slate-800 break-all">
                                                            {contact.value}
                                                        </span>
                                                        <span
                                                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold shrink-0 ${
                                                                contact.isVerified
                                                                    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                                                    : "border-amber-200 bg-amber-50 text-amber-700"
                                                            }`}
                                                        >
                                                            {contact.isVerified ? "verified" : "unverified"}
                                                        </span>
                                                    </div>
                                                    <div className="flex flex-wrap gap-2 shrink-0">
                                                        {!contact.isVerified && (
                                                            <button
                                                                type="button"
                                                                disabled={saving}
                                                                onClick={() => verifyContact(representative._id, contact._id)}
                                                                className="flex-1 sm:flex-none rounded-lg border border-emerald-200 bg-white hover:bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                                            >
                                                                Verify contact
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            disabled={saving}
                                                            onClick={() => removeContact(representative._id, contact._id)}
                                                            className="flex-1 sm:flex-none rounded-lg border border-rose-200 bg-white hover:bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                                        >
                                                            Remove
                                                        </button>
                                                    </div>
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </div>
                            )}
                        </article>
                    );
                })}
            </section>
        </div>
    );
}
