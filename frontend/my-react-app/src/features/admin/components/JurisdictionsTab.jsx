import { useCallback, useEffect, useState } from "react";
import ErrorBanner from "./ErrorBanner";
import Spinner from "./Spinner";
import {
    createAdminJurisdiction,
    getAdminJurisdictions,
    getRepresentativeAuditLogs,
    importAdminJurisdictions,
    setAdminJurisdictionStatus,
    updateAdminJurisdiction,
} from "../services/admin.service";

const EMPTY_FORM = {
    code: "",
    name: "",
    kind: "ward",
    geometry: "",
    sourceLabel: "",
    sourceUrl: "",
    version: "",
};

const KINDS = ["ward", "assembly", "parliamentary", "municipal", "department"];

const STATUS_BADGE = {
    active: "bg-emerald-50 text-emerald-700 border-emerald-200",
    suspended: "bg-rose-50 text-rose-700 border-rose-200",
    draft: "bg-amber-50 text-amber-700 border-amber-200",
};

export default function JurisdictionsTab() {
    const [jurisdictions, setJurisdictions] = useState([]);
    const [auditLogs, setAuditLogs] = useState([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [form, setForm] = useState(EMPTY_FORM);
    const [editingId, setEditingId] = useState("");
    const [geojsonFile, setGeojsonFile] = useState(null);
    const [importSourceLabel, setImportSourceLabel] = useState("");
    const [importSourceUrl, setImportSourceUrl] = useState("");

    const load = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
            const [jurisdictionData, auditData] = await Promise.all([
                getAdminJurisdictions(),
                getRepresentativeAuditLogs(),
            ]);
            setJurisdictions(jurisdictionData.jurisdictions || []);
            setAuditLogs(auditData.logs || []);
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
        setError("");
        setSaving(true);
        try {
            const geometry = JSON.parse(form.geometry);
            const payload = {
                code: form.code.trim(),
                name: form.name.trim(),
                kind: form.kind,
                geometry,
                source: {
                    label: form.sourceLabel.trim(),
                    url: form.sourceUrl.trim(),
                    version: form.version.trim(),
                },
            };
            if (editingId) {
                await updateAdminJurisdiction(editingId, payload);
            } else {
                await createAdminJurisdiction(payload);
            }
            resetForm();
            await load();
        } catch (requestError) {
            setError(requestError instanceof SyntaxError
                ? "Geometry must be valid GeoJSON JSON."
                : requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const beginEdit = (jurisdiction) => {
        setEditingId(jurisdiction._id);
        setForm({
            code: jurisdiction.code,
            name: jurisdiction.name,
            kind: jurisdiction.kind,
            geometry: JSON.stringify(jurisdiction.geometry, null, 2),
            sourceLabel: jurisdiction.source?.label || "",
            sourceUrl: jurisdiction.source?.url || "",
            version: jurisdiction.source?.version || "",
        });
    };

    const importFile = async (event) => {
        event.preventDefault();
        const formElement = event.currentTarget;
        if (!geojsonFile) {
            setError("Choose a GeoJSON Feature or FeatureCollection to import.");
            return;
        }
        setSaving(true);
        setError("");
        try {
            const geojson = JSON.parse(await geojsonFile.text());
            await importAdminJurisdictions({
                geojson,
                source: {
                    label: importSourceLabel.trim(),
                    url: importSourceUrl.trim(),
                },
            });
            setGeojsonFile(null);
            formElement.reset();
            await load();
        } catch (requestError) {
            setError(requestError instanceof SyntaxError
                ? "The selected file is not valid JSON."
                : requestError.message);
        } finally {
            setSaving(false);
        }
    };

    const changeStatus = async (jurisdiction) => {
        const status = jurisdiction.status === "active" ? "suspended" : "active";
        setSaving(true);
        setError("");
        try {
            await setAdminJurisdictionStatus(jurisdiction._id, status);
            await load();
        } catch (requestError) {
            setError(requestError.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="space-y-5 min-w-0">
            <ErrorBanner message={error} />

            <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm">
                <h2 className="text-base sm:text-lg font-bold text-slate-900">Import authoritative GeoJSON</h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-600 break-words">
                    Imports accept up to 250 Polygon/MultiPolygon features. Required properties: <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">code</code>, <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">name</code>, and <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">kind</code> (ward, assembly, parliamentary, municipal, or department). Imported boundaries remain drafts until reviewed and activated.
                </p>
                <form onSubmit={importFile} className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        GeoJSON file
                        <input
                            required
                            type="file"
                            accept=".json,.geojson,application/geo+json,application/json"
                            onChange={(event) => setGeojsonFile(event.target.files?.[0] || null)}
                            className="mt-1 block w-full min-w-0 max-w-full rounded-lg border border-slate-300 bg-slate-50/50 px-2.5 py-1.5 text-xs sm:text-sm text-slate-700 cursor-pointer file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-emerald-50 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-emerald-700 hover:file:bg-emerald-100"
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Source title
                        <input
                            required
                            maxLength={160}
                            value={importSourceLabel}
                            onChange={(event) => setImportSourceLabel(event.target.value)}
                            className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                        />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700 md:col-span-2">
                        Official source URL (HTTPS)
                        <input
                            required
                            type="url"
                            value={importSourceUrl}
                            onChange={(event) => setImportSourceUrl(event.target.value)}
                            className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                        />
                    </label>
                    <div className="md:col-span-2">
                        <button
                            disabled={saving}
                            className="w-full sm:w-auto rounded-lg bg-emerald-600 hover:bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {saving ? "Importing…" : "Import as drafts"}
                        </button>
                    </div>
                </form>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm">
                <h2 className="text-base sm:text-lg font-bold text-slate-900">
                    {editingId ? "Edit jurisdiction" : "Add jurisdiction"}
                </h2>
                <p className="mt-1 text-xs sm:text-sm text-slate-500">
                    Coordinates must use GeoJSON order [longitude, latitude]; polygon rings must be closed.
                </p>
                <form onSubmit={submit} className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Code
                        <input required maxLength={80} value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Name
                        <input required maxLength={160} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Kind
                        <div className="relative mt-1">
                            <select value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })} className="w-full min-w-0 appearance-none truncate rounded-lg border border-slate-300 bg-white pl-3 pr-9 py-2 text-sm cursor-pointer">
                                {KINDS.map((kind) => <option key={kind}>{kind}</option>)}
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
                        Boundary data version
                        <input maxLength={100} value={form.version} onChange={(event) => setForm({ ...form, version: event.target.value })} className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Source title
                        <input required maxLength={160} value={form.sourceLabel} onChange={(event) => setForm({ ...form, sourceLabel: event.target.value })} className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700">
                        Source URL (HTTPS)
                        <input required type="url" value={form.sourceUrl} onChange={(event) => setForm({ ...form, sourceUrl: event.target.value })} className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="block min-w-0 text-sm font-medium text-slate-700 md:col-span-2">
                        GeoJSON geometry
                        <textarea
                            required
                            rows={8}
                            value={form.geometry}
                            onChange={(event) => setForm({ ...form, geometry: event.target.value })}
                            placeholder={'{"type":"Polygon","coordinates":[...]} '}
                            className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
                        />
                    </label>
                    <div className="flex flex-col sm:flex-row gap-2 md:col-span-2">
                        <button
                            disabled={saving}
                            className="w-full sm:w-auto rounded-lg bg-emerald-600 hover:bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {saving ? "Saving…" : editingId ? "Save changes" : "Create draft"}
                        </button>
                        {editingId && (
                            <button
                                type="button"
                                onClick={resetForm}
                                className="w-full sm:w-auto rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2 text-sm font-medium text-slate-700 transition cursor-pointer"
                            >
                                Cancel edit
                            </button>
                        )}
                    </div>
                </form>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-base sm:text-lg font-bold text-slate-900">Jurisdictions</h2>
                    <span className="text-xs font-medium text-slate-500">
                        {jurisdictions.length} {jurisdictions.length === 1 ? "record" : "records"}
                    </span>
                </div>
                {loading ? <Spinner /> : jurisdictions.length === 0 ? (
                    <p className="py-8 text-center text-sm text-slate-500">
                        Jurisdiction mapping is unavailable until real boundary data is imported.
                    </p>
                ) : (
                    <>
                        {/* Mobile & small tablet card view (< md) */}
                        <div className="mt-3 block md:hidden space-y-3">
                            {jurisdictions.map((jurisdiction) => (
                                <article
                                    key={jurisdiction._id}
                                    className="rounded-xl border border-slate-200 bg-slate-50/40 p-3.5 space-y-3"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="text-xs font-bold uppercase tracking-wide text-slate-500 break-all">
                                                {jurisdiction.code}
                                            </p>
                                            <h3 className="text-sm font-semibold text-slate-900 break-words">
                                                {jurisdiction.name}
                                            </h3>
                                        </div>
                                        <span
                                            className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                                                STATUS_BADGE[jurisdiction.status] || "bg-slate-100 text-slate-700 border-slate-200"
                                            }`}
                                        >
                                            {jurisdiction.status}
                                        </span>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                                        <span className="rounded-md bg-slate-100 px-2 py-0.5 font-medium capitalize text-slate-700">
                                            {jurisdiction.kind}
                                        </span>
                                        {jurisdiction.source?.url && (
                                            <a
                                                href={jurisdiction.source.url}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="truncate max-w-full text-blue-700 underline hover:text-blue-800 cursor-pointer"
                                            >
                                                {jurisdiction.source?.label || "Source"}
                                            </a>
                                        )}
                                    </div>

                                    <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-200/70">
                                        <button
                                            type="button"
                                            onClick={() => beginEdit(jurisdiction)}
                                            className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition cursor-pointer"
                                        >
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            disabled={saving || jurisdiction.status === "draft"}
                                            onClick={() => changeStatus(jurisdiction)}
                                            className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            {jurisdiction.status === "active" ? "Suspend" : "Activate"}
                                        </button>
                                    </div>
                                </article>
                            ))}
                        </div>

                        {/* Desktop & tablet table view (>= md) */}
                        <div className="mt-3 hidden md:block overflow-x-auto">
                            <table className="w-full min-w-[680px] text-left text-sm">
                                <thead className="border-b text-xs uppercase text-slate-500">
                                    <tr>
                                        <th className="py-2 pr-3">Code / Name</th>
                                        <th className="py-2 pr-3">Kind</th>
                                        <th className="py-2 pr-3">Status</th>
                                        <th className="py-2 pr-3">Source</th>
                                        <th className="py-2">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {jurisdictions.map((jurisdiction) => (
                                        <tr key={jurisdiction._id} className="border-b border-slate-100">
                                            <td className="py-3 pr-3 max-w-[240px]">
                                                <strong className="block break-words">{jurisdiction.code}</strong>
                                                <span className="text-slate-600 break-words">{jurisdiction.name}</span>
                                            </td>
                                            <td className="py-3 pr-3 capitalize">{jurisdiction.kind}</td>
                                            <td className="py-3 pr-3">
                                                <span
                                                    className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-semibold capitalize ${
                                                        STATUS_BADGE[jurisdiction.status] || "bg-slate-100 text-slate-700 border-slate-200"
                                                    }`}
                                                >
                                                    {jurisdiction.status}
                                                </span>
                                            </td>
                                            <td className="py-3 pr-3 max-w-[200px] truncate">
                                                <a
                                                    href={jurisdiction.source?.url}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="text-blue-700 underline hover:text-blue-800 cursor-pointer"
                                                >
                                                    {jurisdiction.source?.label || "Source"}
                                                </a>
                                            </td>
                                            <td className="py-3">
                                                <div className="flex flex-wrap gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => beginEdit(jurisdiction)}
                                                        className="rounded border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition cursor-pointer"
                                                    >
                                                        Edit
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={saving || jurisdiction.status === "draft"}
                                                        onClick={() => changeStatus(jurisdiction)}
                                                        className="rounded border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                                                    >
                                                        {jurisdiction.status === "active" ? "Suspend" : "Activate"}
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </>
                )}
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm">
                <h2 className="text-base sm:text-lg font-bold text-slate-900">Recent admin audit events</h2>
                {auditLogs.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-500">No Representative Connect management actions recorded yet.</p>
                ) : (
                    <ul className="mt-3 divide-y divide-slate-100">
                        {auditLogs.map((entry) => (
                            <li
                                key={entry._id}
                                className="flex flex-col gap-1 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between"
                            >
                                <div className="min-w-0 break-words text-slate-700">
                                    <span className="font-semibold text-slate-900">{entry.action}</span>
                                    {" · "}{entry.entityType} · {entry.outcome}
                                    {" · "}{entry.actorId?.name || "Admin"}
                                </div>
                                <span className="shrink-0 text-xs text-slate-500">
                                    {entry.createdAt ? new Date(entry.createdAt).toLocaleString() : ""}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
}
