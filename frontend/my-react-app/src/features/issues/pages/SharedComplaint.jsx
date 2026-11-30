import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { getSharedIssue } from "../services/issue.service";

const FIELD_LABELS = {
    title: "Complaint",
    description: "Description",
    category: "Category",
    location: "Location",
    status: "Status",
    image: "Image",
};

export default function SharedComplaint() {
    const { token } = useParams();
    const [complaint, setComplaint] = useState(null);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let mounted = true;
        Promise.resolve().then(() => getSharedIssue(token))
            .then((response) => {
                if (mounted) setComplaint(response.complaint);
            })
            .catch((requestError) => {
                if (mounted) setError(requestError.message);
            })
            .finally(() => {
                if (mounted) setLoading(false);
            });
        return () => { mounted = false; };
    }, [token]);

    return (
        <main className="min-h-screen bg-slate-50 px-4 py-10 text-slate-800">
            <article className="mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
                <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">FixNear · Consented complaint share</p>
                <h1 className="mt-2 text-2xl font-bold text-slate-900">Civic complaint</h1>
                {loading ? (
                    <p className="mt-5 text-sm text-slate-500">Loading shared complaint…</p>
                ) : error ? (
                    <p role="alert" className="mt-5 rounded-lg bg-amber-50 p-4 text-sm text-amber-900">
                        {error}. This share link may have expired or been revoked.
                    </p>
                ) : (
                    <div className="mt-5 space-y-4">
                        {Object.entries(complaint || {}).map(([field, value]) => {
                            if (field === "image" && typeof value === "string") {
                                return (
                                    <div key={field}>
                                        <h2 className="text-sm font-semibold text-slate-700">{FIELD_LABELS[field]}</h2>
                                        <img
                                            src={value}
                                            alt="Citizen-consented complaint image"
                                            referrerPolicy="no-referrer"
                                            className="mt-2 max-h-96 rounded-xl border border-slate-200 object-contain"
                                        />
                                    </div>
                                );
                            }
                            if (typeof value !== "string" && typeof value !== "number") return null;
                            return (
                                <div key={field}>
                                    <h2 className="text-sm font-semibold text-slate-700">{FIELD_LABELS[field] || field}</h2>
                                    <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-800">{value}</p>
                                </div>
                            );
                        })}
                        <p className="border-t border-slate-100 pt-4 text-xs text-slate-500">
                            This page contains only the complaint fields the citizen chose to share. It does not expose their FixNear account details.
                        </p>
                    </div>
                )}
            </article>
        </main>
    );
}
