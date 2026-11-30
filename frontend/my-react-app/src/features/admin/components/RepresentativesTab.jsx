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
        <div className="space-y-5">
            <ErrorBanner message={error} />

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">
                    {editingId ? "Edit representative" : "Add representative"}
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                    New profiles are unverified and cannot be used for citizen notifications until an admin verifies them.
                </p>
                <form onSubmit={submit} className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="text-sm font-medium text-slate-700">
                        Name
                        <input
                            required
                            maxLength={160}
                            value={form.name}
                            onChange={(event) => setForm({ ...form, name: event.target.value })}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Office type
                        <select
                            value={form.officeType}
                            onChange={(event) => setForm({ ...form, officeType: event.target.value })}
                            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
                        >
                            {OFFICE_TYPES.map((type) => <option key={type}>{type}</option>)}
                        </select>
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Official title
                        <input
                            maxLength={160}
                            value={form.officialTitle}
                            onChange={(event) => setForm({ ...form, officialTitle: event.target.value })}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Party (optional)
                        <input
                            maxLength={120}
                            value={form.party}
                            onChange={(event) => setForm({ ...form, party: event.target.value })}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <label className="text-sm font-medium text-slate-700 md:col-span-2">
                        Department associations (comma-separated)
                        <input
                            value={form.departments}
                            onChange={(event) => setForm({ ...form, departments: event.target.value })}
                            placeholder="For example: Public Works, Water"
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <fieldset className="md:col-span-2">
                        <legend className="text-sm font-medium text-slate-700">Jurisdictions</legend>
                        <div className="mt-2 flex flex-wrap gap-2">
                            {jurisdictions.length === 0 ? (
                                <span className="text-sm text-amber-700">No jurisdictions imported yet.</span>
                            ) : jurisdictions.map((jurisdiction) => (
                                <label
                                    key={jurisdiction._id}
                                    className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm"
                                >
                                    <input
                                        type="checkbox"
                                        checked={form.jurisdictionIds.includes(jurisdiction._id)}
                                        onChange={() => toggleJurisdiction(jurisdiction._id)}
                                    />
                                    {jurisdiction.name} ({jurisdiction.kind}; {jurisdiction.status})
                                </label>
                            ))}
                        </div>
                    </fieldset>
                    <div className="flex gap-2 md:col-span-2">
                        <button
                            disabled={saving}
                            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                            {saving ? "Saving…" : editingId ? "Save changes" : "Create profile"}
                        </button>
                        {editingId && (
                            <button type="button" onClick={resetForm} className="rounded-lg border px-4 py-2 text-sm">
                                Cancel edit
                            </button>
                        )}
                    </div>
                </form>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">Official source for verification</h2>
                <p className="mt-1 text-sm text-slate-500">
                    Verification is admin-only. Use an official HTTPS source; contact details are verified separately.
                </p>
                <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <input
                        value={sourceLabel}
                        onChange={(event) => setSourceLabel(event.target.value)}
                        placeholder="Source title"
                        maxLength={160}
                        className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    <input
                        value={sourceUrl}
                        onChange={(event) => setSourceUrl(event.target.value)}
                        placeholder="https://official-source.example"
                        maxLength={2048}
                        className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                </div>
            </section>

            <section className="space-y-3">
                <h2 className="text-lg font-bold text-slate-900">Representative directory</h2>
                {loading ? <Spinner /> : representatives.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
                        No representatives have been added. No sample profiles are preloaded.
                    </p>
                ) : representatives.map((representative) => (
                    <article key={representative._id} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                            <div>
                                <h3 className="font-semibold text-slate-900">{representative.name}</h3>
                                <p className="text-sm text-slate-600">
                                    {representative.officeType}{representative.officialTitle ? ` · ${representative.officialTitle}` : ""}
                                </p>
                                <p className="mt-1 text-xs text-slate-500">
                                    Verification: {representative.verificationStatus} · Profile: {representative.status}
                                </p>
                                <p className="mt-1 text-xs text-slate-500">
                                    Jurisdictions: {(representative.jurisdictionIds || [])
                                        .map((item) => typeof item === "string" ? item : `${item.name} (${item.kind})`)
                                        .join(", ") || "None"}
                                </p>
                                {representative.verificationSource && (
                                    <a
                                        href={representative.verificationSource.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="mt-1 inline-block text-xs text-blue-700 underline"
                                    >
                                        Verified from {representative.verificationSource.label}
                                    </a>
                                )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <button type="button" onClick={() => beginEdit(representative)} className="rounded-lg border px-3 py-2 text-sm">
                                    Edit
                                </button>
                                <button
                                    type="button"
                                    disabled={saving || representative.verificationStatus === "verified"}
                                    onClick={() => verify(representative._id)}
                                    className="rounded-lg border border-emerald-200 px-3 py-2 text-sm font-medium text-emerald-800 disabled:opacity-50"
                                >
                                    Verify profile
                                </button>
                                <button
                                    type="button"
                                    disabled={saving}
                                    onClick={() => changeStatus(representative)}
                                    className="rounded-lg border border-rose-200 px-3 py-2 text-sm font-medium text-rose-700 disabled:opacity-50"
                                >
                                    {representative.status === "suspended" ? "Reactivate" : "Suspend"}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setSelectedId(selectedId === representative._id ? "" : representative._id)}
                                    className="rounded-lg border px-3 py-2 text-sm"
                                >
                                    Contacts
                                </button>
                            </div>
                        </div>
                        {selectedId === representative._id && (
                            <div className="mt-4 border-t border-slate-100 pt-4">
                                <form
                                    className="flex flex-col gap-2 sm:flex-row"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        addContact(representative._id);
                                    }}
                                >
                                    <select value={contactType} onChange={(event) => setContactType(event.target.value)} className="rounded-lg border px-3 py-2 text-sm">
                                        <option value="email">Official email</option>
                                        <option value="phone">Official phone</option>
                                        <option value="website">Official website</option>
                                    </select>
                                    <input
                                        required
                                        value={contactValue}
                                        onChange={(event) => setContactValue(event.target.value)}
                                        placeholder="Contact value"
                                        className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm"
                                    />
                                    <button disabled={saving} className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">
                                        Add unverified contact
                                    </button>
                                </form>
                                {(representative.officialContacts || []).length === 0 ? (
                                    <p className="mt-3 text-sm text-slate-500">No official contacts added.</p>
                                ) : (
                                    <ul className="mt-3 space-y-2">
                                        {representative.officialContacts.map((contact) => (
                                            <li key={contact._id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-3 text-sm">
                                                <span>
                                                    {contact.type}: {contact.value} · {contact.isVerified ? "verified" : "unverified"}
                                                </span>
                                                <div className="flex gap-2">
                                                    {!contact.isVerified && (
                                                    <button
                                                        type="button"
                                                        disabled={saving}
                                                        onClick={() => verifyContact(representative._id, contact._id)}
                                                        className="rounded border border-emerald-200 px-3 py-1 text-xs font-semibold text-emerald-800 disabled:opacity-50"
                                                    >
                                                        Verify contact
                                                    </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        disabled={saving}
                                                        onClick={() => removeContact(representative._id, contact._id)}
                                                        className="rounded border border-rose-200 px-3 py-1 text-xs font-semibold text-rose-700 disabled:opacity-50"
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
                ))}
            </section>
        </div>
    );
}
