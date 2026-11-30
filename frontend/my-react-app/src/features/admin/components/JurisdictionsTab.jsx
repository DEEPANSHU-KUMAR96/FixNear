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
        <div className="space-y-5">
            <ErrorBanner message={error} />

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">Import authoritative GeoJSON</h2>
                <p className="mt-1 text-sm text-slate-600">
                    Imports accept up to 250 Polygon/MultiPolygon features. Required properties: <code>code</code>, <code>name</code>, and <code>kind</code> (ward, assembly, parliamentary, municipal, or department). Imported boundaries remain drafts until reviewed and activated.
                </p>
                <form onSubmit={importFile} className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="text-sm font-medium text-slate-700">
                        GeoJSON file
                        <input
                            required
                            type="file"
                            accept=".json,.geojson,application/geo+json,application/json"
                            onChange={(event) => setGeojsonFile(event.target.files?.[0] || null)}
                            className="mt-1 block w-full text-sm"
                        />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Source title
                        <input
                            required
                            maxLength={160}
                            value={importSourceLabel}
                            onChange={(event) => setImportSourceLabel(event.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <label className="text-sm font-medium text-slate-700 md:col-span-2">
                        Official source URL (HTTPS)
                        <input
                            required
                            type="url"
                            value={importSourceUrl}
                            onChange={(event) => setImportSourceUrl(event.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
                        />
                    </label>
                    <button disabled={saving} className="w-fit rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                        {saving ? "Importing…" : "Import as drafts"}
                    </button>
                </form>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">
                    {editingId ? "Edit jurisdiction" : "Add jurisdiction"}
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                    Coordinates must use GeoJSON order [longitude, latitude]; polygon rings must be closed.
                </p>
                <form onSubmit={submit} className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="text-sm font-medium text-slate-700">
                        Code
                        <input required maxLength={80} value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Name
                        <input required maxLength={160} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Kind
                        <select value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2">
                            {KINDS.map((kind) => <option key={kind}>{kind}</option>)}
                        </select>
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Boundary data version
                        <input maxLength={100} value={form.version} onChange={(event) => setForm({ ...form, version: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Source title
                        <input required maxLength={160} value={form.sourceLabel} onChange={(event) => setForm({ ...form, sourceLabel: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" />
                    </label>
                    <label className="text-sm font-medium text-slate-700">
                        Source URL (HTTPS)
                        <input required type="url" value={form.sourceUrl} onChange={(event) => setForm({ ...form, sourceUrl: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" />
                    </label>
                    <label className="text-sm font-medium text-slate-700 md:col-span-2">
                        GeoJSON geometry
                        <textarea
                            required
                            rows={8}
                            value={form.geometry}
                            onChange={(event) => setForm({ ...form, geometry: event.target.value })}
                            placeholder={'{"type":"Polygon","coordinates":[...]} '}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
                        />
                    </label>
                    <div className="flex gap-2 md:col-span-2">
                        <button disabled={saving} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                            {saving ? "Saving…" : editingId ? "Save changes" : "Create draft"}
                        </button>
                        {editingId && <button type="button" onClick={resetForm} className="rounded-lg border px-4 py-2 text-sm">Cancel edit</button>}
                    </div>
                </form>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">Jurisdictions</h2>
                {loading ? <Spinner /> : jurisdictions.length === 0 ? (
                    <p className="py-8 text-center text-sm text-slate-500">
                        Jurisdiction mapping is unavailable until real boundary data is imported.
                    </p>
                ) : (
                    <div className="mt-3 overflow-x-auto">
                        <table className="w-full min-w-[700px] text-left text-sm">
                            <thead className="border-b text-xs uppercase text-slate-500">
                                <tr><th className="py-2 pr-3">Code / Name</th><th className="py-2 pr-3">Kind</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Source</th><th className="py-2">Actions</th></tr>
                            </thead>
                            <tbody>
                                {jurisdictions.map((jurisdiction) => (
                                    <tr key={jurisdiction._id} className="border-b border-slate-100">
                                        <td className="py-3 pr-3"><strong>{jurisdiction.code}</strong><br />{jurisdiction.name}</td>
                                        <td className="py-3 pr-3">{jurisdiction.kind}</td>
                                        <td className="py-3 pr-3">{jurisdiction.status}</td>
                                        <td className="py-3 pr-3">
                                            <a href={jurisdiction.source?.url} target="_blank" rel="noreferrer" className="text-blue-700 underline">
                                                {jurisdiction.source?.label || "Source"}
                                            </a>
                                        </td>
                                        <td className="py-3">
                                            <div className="flex gap-2">
                                                <button type="button" onClick={() => beginEdit(jurisdiction)} className="rounded border px-2 py-1">Edit</button>
                                                <button
                                                    type="button"
                                                    disabled={saving || jurisdiction.status === "draft"}
                                                    onClick={() => changeStatus(jurisdiction)}
                                                    className="rounded border px-2 py-1 disabled:opacity-50"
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
                )}
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-bold text-slate-900">Recent admin audit events</h2>
                {auditLogs.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-500">No Representative Connect management actions recorded yet.</p>
                ) : (
                    <ul className="mt-3 divide-y divide-slate-100">
                        {auditLogs.map((entry) => (
                            <li key={entry._id} className="py-2 text-sm">
                                <span className="font-medium">{entry.action}</span>
                                {" · "}{entry.entityType} · {entry.outcome}
                                {" · "}{entry.actorId?.name || "Admin"}
                                <span className="ml-2 text-xs text-slate-500">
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
