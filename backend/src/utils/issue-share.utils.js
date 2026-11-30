export const CONSENT_FIELDS = new Set([
    "title",
    "description",
    "category",
    "location",
    "status",
    "image",
]);

export const validateConsent = (consent) => {
    if (
        consent?.confirmed !== true ||
        !Array.isArray(consent.fields) ||
        consent.fields.length === 0 ||
        consent.fields.length > CONSENT_FIELDS.size ||
        consent.fields.some((field) => !CONSENT_FIELDS.has(field)) ||
        new Set(consent.fields).size !== consent.fields.length
    ) return null;
    return consent.fields;
};

export const createSharedSnapshot = (issue, fields) => {
    const snapshot = {};
    for (const field of fields) {
        if (field === "image") {
            if (issue.image) snapshot.image = issue.image;
        } else {
            snapshot[field] = issue[field];
        }
    }
    return snapshot;
};

export const normalizeWhatsAppNumber = (value) => {
    if (typeof value !== "string") return null;
    const normalized = value.replace(/[ ()-]/g, "");
    if (!/^\+[1-9]\d{7,14}$/.test(normalized)) return null;
    return normalized.slice(1);
};
