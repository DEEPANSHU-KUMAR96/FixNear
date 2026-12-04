import mongoose from "mongoose";
import AuditLog from "../models/audit-log.model.js";
import Jurisdiction from "../models/jurisdiction.model.js";
import Representative from "../models/representative.model.js";
import { isHttpsUrl, isValidPolygonGeometry } from "../utils/geojson.utils.js";

const jurisdictionKinds = ["ward", "assembly", "parliamentary", "municipal", "department"];
const representativeTypes = [
    "Ward Councillor",
    "MLA",
    "MP",
    "Municipal Officer",
    "Department Officer",
];
const contactTypes = ["email", "phone", "website"];

const sendError = (res, error, action) => {
    if (error?.name === "ValidationError" || error?.name === "CastError") {
        return res.status(400).json({ success: false, message: error.message });
    }
    if (error?.code === 11000) {
        return res.status(409).json({
            success: false,
            message: "A record with a conflicting unique value already exists",
        });
    }
    console.error(`${action}:`, error);
    return res.status(500).json({ success: false, message: "Request could not be completed" });
};

const isValidSource = (source) =>
    source &&
    typeof source.label === "string" &&
    source.label.trim().length > 0 &&
    source.label.trim().length <= 160 &&
    isHttpsUrl(source.url);

const withAudit = async (req, { action, entityType, entityId, details }, operation) => {
    const audit = await AuditLog.create({
        actorId: req.user._id,
        action,
        entityType,
        entityId: entityId || null,
        outcome: "started",
        details,
    });

    try {
        const result = await operation();
        if (result === null) {
            audit.outcome = "failed";
            audit.errorCode = "not_found";
            await audit.save();
            return null;
        }
        if (result?._id) audit.entityId = result._id;
        audit.outcome = "succeeded";
        await audit.save();
        return result;
    } catch (error) {
        audit.outcome = "failed";
        audit.errorCode = error?.code === 11000 ? "duplicate_record" : error?.name || "operation_failed";
        await audit.save().catch((auditError) => {
            console.error("Failed to finalize representative audit event:", auditError);
        });
        throw error;
    }
};

const validateJurisdictionIds = async (ids) => {
    if (ids === undefined) return true;
    if (!Array.isArray(ids) || ids.length > 100) return false;
    if (ids.some((id) => !mongoose.isObjectIdOrHexString(id))) return false;
    const uniqueIds = [...new Set(ids.map(String))];
    if (uniqueIds.length !== ids.length) return false;
    return (await Jurisdiction.countDocuments({ _id: { $in: uniqueIds } })) === uniqueIds.length;
};

const normalizeContact = (contact) => {
    if (
        !contact ||
        typeof contact !== "object" ||
        !contactTypes.includes(contact.type) ||
        typeof contact.value !== "string"
    ) return null;

    const value = contact.value.trim();
    if (!value || value.length > 320) return null;

    if (contact.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return null;
    }
    if (contact.type === "phone" && !/^\+?[0-9 ()-]{7,24}$/.test(value)) {
        return null;
    }
    if (contact.type === "website" && !isHttpsUrl(value)) {
        return null;
    }

    return { type: contact.type, value };
};

const sourceFromBody = (body) => ({
    label: body?.label?.trim(),
    url: body?.url?.trim(),
});

export const getAdminRepresentatives = async (_req, res) => {
    try {
        const representatives = await Representative.find()
            .populate("jurisdictionIds", "code name kind status")
            .populate("verifiedBy", "name email")
            .sort({ updatedAt: -1 })
            .lean();
        return res.status(200).json({ success: true, representatives });
    } catch (error) {
        return sendError(res, error, "Failed to fetch representatives");
    }
};

export const createRepresentative = async (req, res) => {
    const {
        name,
        officeType,
        officialTitle,
        party,
        jurisdictionIds,
        departmentAssociations,
        officialContacts,
    } = req.body || {};

    if (typeof name !== "string" || !name.trim() || !representativeTypes.includes(officeType)) {
        return res.status(400).json({
            success: false,
            message: "A representative name and valid office type are required",
        });
    }
    if (!await validateJurisdictionIds(jurisdictionIds)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction IDs" });
    }
    if (officialContacts !== undefined &&
        (!Array.isArray(officialContacts) || officialContacts.length > 20 ||
            officialContacts.some((contact) => !normalizeContact(contact)))) {
        return res.status(400).json({
            success: false,
            message: "Official contacts must contain valid email, phone, or HTTPS website values",
        });
    }
    if (officialContacts?.some((contact) =>
        Object.hasOwn(contact, "isVerified") ||
        Object.hasOwn(contact, "verifiedAt") ||
        Object.hasOwn(contact, "verificationSource")
    )) {
        return res.status(400).json({
            success: false,
            message: "Contact verification must use the admin verification action",
        });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.created",
            entityType: "Representative",
            details: { officeType },
        }, () => Representative.create({
            name: name.trim(),
            officeType,
            officialTitle,
            party,
            jurisdictionIds,
            departmentAssociations,
            officialContacts: officialContacts?.map(normalizeContact) || [],
            createdBy: req.user._id,
            updatedBy: req.user._id,
        }));
        return res.status(201).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to create representative");
    }
};

export const updateRepresentative = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid representative ID" });
    }
    const allowedFields = [
        "name",
        "officeType",
        "officialTitle",
        "party",
        "jurisdictionIds",
        "departmentAssociations",
    ];
    const updates = req.body;
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        return res.status(400).json({ success: false, message: "Invalid representative update" });
    }
    const fields = Object.keys(updates);
    if (!fields.length || fields.some((field) => !allowedFields.includes(field))) {
        return res.status(400).json({
            success: false,
            message: "Update only supported representative profile fields",
        });
    }
    if (!await validateJurisdictionIds(updates.jurisdictionIds)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction IDs" });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.updated",
            entityType: "Representative",
            entityId: req.params.id,
            details: { fields },
        }, async () => {
            const record = await Representative.findById(req.params.id);
            if (!record) return null;
            for (const field of fields) record[field] = updates[field];
            record.verificationStatus = "unverified";
            record.verificationSource = undefined;
            record.verifiedAt = null;
            record.verifiedBy = null;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!representative) {
            return res.status(404).json({ success: false, message: "Representative not found" });
        }
        return res.status(200).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to update representative");
    }
};

export const verifyRepresentative = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid representative ID" });
    }
    const source = sourceFromBody(req.body);
    if (!isValidSource(source)) {
        return res.status(400).json({
            success: false,
            message: "A verification source label and HTTPS URL are required",
        });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.verified",
            entityType: "Representative",
            entityId: req.params.id,
            details: { sourceLabel: source.label },
        }, async () => {
            const record = await Representative.findById(req.params.id);
            if (!record) return null;
            record.verificationStatus = "verified";
            record.verificationSource = source;
            record.verifiedAt = new Date();
            record.verifiedBy = req.user._id;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!representative) {
            return res.status(404).json({ success: false, message: "Representative not found" });
        }
        return res.status(200).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to verify representative");
    }
};

export const setRepresentativeSuspended = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid representative ID" });
    }
    const { suspended, reason } = req.body || {};
    if (typeof suspended !== "boolean" ||
        (suspended && (typeof reason !== "string" || !reason.trim() || reason.length > 500))) {
        return res.status(400).json({
            success: false,
            message: "Provide a suspension state and a reason when suspending",
        });
    }

    try {
        const representative = await withAudit(req, {
            action: suspended ? "representative.suspended" : "representative.reactivated",
            entityType: "Representative",
            entityId: req.params.id,
            details: { reason: suspended ? reason.trim() : undefined },
        }, async () => Representative.findByIdAndUpdate(
            req.params.id,
            {
                $set: {
                    status: suspended ? "suspended" : "active",
                    suspensionReason: suspended ? reason.trim() : "",
                    updatedBy: req.user._id,
                },
            },
            { returnDocument: "after", runValidators: true }
        ));
        if (!representative) {
            return res.status(404).json({ success: false, message: "Representative not found" });
        }
        return res.status(200).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to update representative status");
    }
};

export const addRepresentativeContact = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid representative ID" });
    }
    const contact = normalizeContact(req.body);
    if (!contact ||
        Object.hasOwn(req.body || {}, "isVerified") ||
        Object.hasOwn(req.body || {}, "verificationSource")) {
        return res.status(400).json({ success: false, message: "Invalid or pre-verified contact" });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.contact_added",
            entityType: "Representative",
            entityId: req.params.id,
            details: { contactType: contact.type },
        }, async () => {
            const record = await Representative.findById(req.params.id);
            if (!record) return null;
            if (record.officialContacts.some((item) =>
                item.type === contact.type && item.value.toLowerCase() === contact.value.toLowerCase()
            )) {
                const error = new Error("Contact already exists");
                error.code = "CONTACT_EXISTS";
                throw error;
            }
            record.officialContacts.push(contact);
            record.verificationStatus = "unverified";
            record.verificationSource = undefined;
            record.verifiedAt = null;
            record.verifiedBy = null;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!representative) {
            return res.status(404).json({ success: false, message: "Representative not found" });
        }
        return res.status(201).json({ success: true, representative });
    } catch (error) {
        if (error.code === "CONTACT_EXISTS") {
            return res.status(409).json({ success: false, message: error.message });
        }
        return sendError(res, error, "Failed to add representative contact");
    }
};

export const removeRepresentativeContact = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id) ||
        !mongoose.isObjectIdOrHexString(req.params.contactId)) {
        return res.status(400).json({ success: false, message: "Invalid representative or contact ID" });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.contact_removed",
            entityType: "Representative",
            entityId: req.params.id,
            details: { contactId: req.params.contactId },
        }, async () => {
            const record = await Representative.findById(req.params.id);
            if (!record) return null;
            const contact = record.officialContacts.id(req.params.contactId);
            if (!contact) return null;
            contact.deleteOne();
            record.verificationStatus = "unverified";
            record.verificationSource = undefined;
            record.verifiedAt = null;
            record.verifiedBy = null;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!representative) {
            return res.status(404).json({
                success: false,
                message: "Representative or contact not found",
            });
        }
        return res.status(200).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to remove representative contact");
    }
};

export const verifyRepresentativeContact = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id) ||
        !mongoose.isObjectIdOrHexString(req.params.contactId)) {
        return res.status(400).json({ success: false, message: "Invalid representative or contact ID" });
    }
    const source = sourceFromBody(req.body);
    if (!isValidSource(source)) {
        return res.status(400).json({
            success: false,
            message: "A contact verification source label and HTTPS URL are required",
        });
    }

    try {
        const representative = await withAudit(req, {
            action: "representative.contact_verified",
            entityType: "Representative",
            entityId: req.params.id,
            details: { contactId: req.params.contactId, sourceLabel: source.label },
        }, async () => {
            const record = await Representative.findById(req.params.id);
            if (!record) return null;
            const contact = record.officialContacts.id(req.params.contactId);
            if (!contact) return null;
            contact.isVerified = true;
            contact.verificationSource = source;
            contact.verifiedAt = new Date();
            contact.verifiedBy = req.user._id;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!representative) {
            return res.status(404).json({
                success: false,
                message: "Representative or contact not found",
            });
        }
        return res.status(200).json({ success: true, representative });
    } catch (error) {
        return sendError(res, error, "Failed to verify representative contact");
    }
};

const validateJurisdiction = (data) =>
    data &&
    typeof data.code === "string" &&
    data.code.trim().length > 0 &&
    data.code.trim().length <= 80 &&
    typeof data.name === "string" &&
    data.name.trim().length > 0 &&
    data.name.trim().length <= 160 &&
    jurisdictionKinds.includes(data.kind) &&
    isValidPolygonGeometry(data.geometry) &&
    isValidSource(data.source);

const jurisdictionDocument = (data, userId) => ({
    code: data.code.trim(),
    name: data.name.trim(),
    kind: data.kind,
    geometry: data.geometry,
    source: {
        label: data.source.label.trim(),
        url: data.source.url.trim(),
        version: data.source.version?.trim(),
        effectiveFrom: data.source.effectiveFrom || null,
        effectiveTo: data.source.effectiveTo || null,
        importedAt: new Date(),
    },
    departmentAssociations: data.departmentAssociations || [],
    status: "draft",
    createdBy: userId,
    updatedBy: userId,
});

export const getAdminJurisdictions = async (_req, res) => {
    try {
        const jurisdictions = await Jurisdiction.find()
            .populate("parentId", "code name kind")
            .sort({ kind: 1, name: 1 })
            .lean();
        return res.status(200).json({ success: true, jurisdictions });
    } catch (error) {
        return sendError(res, error, "Failed to fetch jurisdictions");
    }
};

export const createJurisdiction = async (req, res) => {
    if (!validateJurisdiction(req.body)) {
        return res.status(400).json({
            success: false,
            message: "Jurisdiction requires a valid code, name, kind, Polygon/MultiPolygon, and HTTPS source",
        });
    }
    try {
        const jurisdiction = await withAudit(req, {
            action: "jurisdiction.created",
            entityType: "Jurisdiction",
            details: { code: req.body.code.trim(), kind: req.body.kind },
        }, () => Jurisdiction.create(jurisdictionDocument(req.body, req.user._id)));
        return res.status(201).json({ success: true, jurisdiction });
    } catch (error) {
        return sendError(res, error, "Failed to create jurisdiction");
    }
};

export const importJurisdictions = async (req, res) => {
    const source = req.body?.source;
    const geojson = req.body?.geojson;
    const features = geojson?.type === "FeatureCollection"
        ? geojson.features
        : geojson?.type === "Feature" ? [geojson] : null;

    if (!isValidSource(source) ||
        !Array.isArray(features) ||
        features.length < 1 ||
        features.length > 250 ||
        features.some((feature) =>
            feature?.type !== "Feature" ||
            !feature.properties ||
            !validateJurisdiction({
                code: feature.properties.code,
                name: feature.properties.name,
                kind: feature.properties.kind,
                geometry: feature.geometry,
                source,
            })
        )) {
        return res.status(400).json({
            success: false,
            message: "Import must be a GeoJSON Feature/FeatureCollection (maximum 250 features) with code, name, supported kind, valid geometry, and HTTPS source",
        });
    }

    const documents = features.map((feature) => jurisdictionDocument({
        ...feature.properties,
        geometry: feature.geometry,
        source,
    }, req.user._id));
    const uniqueCodes = new Set(documents.map((item) => `${item.kind}:${item.code}`));
    if (uniqueCodes.size !== documents.length) {
        return res.status(400).json({
            success: false,
            message: "The GeoJSON import contains duplicate kind/code values",
        });
    }

    try {
        const jurisdictions = await withAudit(req, {
            action: "jurisdiction.imported",
            entityType: "Jurisdiction",
            details: { count: documents.length, sourceLabel: source.label.trim() },
        }, async () => {
            const existing = await Jurisdiction.find({
                $or: documents.map(({ kind, code }) => ({ kind, code })),
            }).select("kind code").lean();
            if (existing.length) {
                const error = new Error("One or more jurisdiction codes already exist");
                error.code = 11000;
                throw error;
            }
            const created = [];
            try {
                for (const document of documents) {
                    created.push(await Jurisdiction.create(document));
                }
            } catch (error) {
                await Jurisdiction.deleteMany({ _id: { $in: created.map((item) => item._id) } });
                throw error;
            }
            return created;
        });
        return res.status(201).json({
            success: true,
            message: `${jurisdictions.length} jurisdiction(s) imported as drafts`,
            jurisdictions,
        });
    } catch (error) {
        return sendError(res, error, "Failed to import jurisdictions");
    }
};

export const updateJurisdiction = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction ID" });
    }
    const allowedFields = [
        "code",
        "name",
        "kind",
        "geometry",
        "source",
        "parentId",
        "departmentAssociations",
    ];
    const updates = req.body;
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction update" });
    }
    const fields = Object.keys(updates);
    if (!fields.length || fields.some((field) => !allowedFields.includes(field))) {
        return res.status(400).json({
            success: false,
            message: "Update only supported jurisdiction fields",
        });
    }
    if (updates.parentId !== undefined &&
        (updates.parentId === req.params.id ||
            !mongoose.isObjectIdOrHexString(updates.parentId) ||
            !await Jurisdiction.exists({ _id: updates.parentId }))) {
        return res.status(400).json({ success: false, message: "Invalid parent jurisdiction ID" });
    }
    try {
        const jurisdiction = await withAudit(req, {
            action: "jurisdiction.updated",
            entityType: "Jurisdiction",
            entityId: req.params.id,
            details: { fields },
        }, async () => {
            const record = await Jurisdiction.findById(req.params.id);
            if (!record) return null;
            const candidate = { ...record.toObject(), ...updates };
            if (!validateJurisdiction(candidate)) {
                const error = new Error("Jurisdiction geometry, source, or metadata is invalid");
                error.name = "ValidationError";
                throw error;
            }
            for (const field of fields) record[field] = updates[field];
            record.status = "draft";
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!jurisdiction) {
            return res.status(404).json({ success: false, message: "Jurisdiction not found" });
        }
        return res.status(200).json({ success: true, jurisdiction });
    } catch (error) {
        return sendError(res, error, "Failed to update jurisdiction");
    }
};

export const setJurisdictionStatus = async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction ID" });
    }
    const { status } = req.body || {};
    if (!["active", "suspended"].includes(status)) {
        return res.status(400).json({ success: false, message: "Invalid jurisdiction status" });
    }
    try {
        const jurisdiction = await withAudit(req, {
            action: status === "active" ? "jurisdiction.activated" : "jurisdiction.suspended",
            entityType: "Jurisdiction",
            entityId: req.params.id,
            details: {},
        }, async () => {
            const record = await Jurisdiction.findById(req.params.id);
            if (!record) return null;
            if (status === "active" &&
                (!isValidPolygonGeometry(record.geometry) || !isValidSource(record.source))) {
                const error = new Error("Jurisdiction geometry and source must be valid before activation");
                error.name = "ValidationError";
                throw error;
            }
            record.status = status;
            record.updatedBy = req.user._id;
            return record.save();
        });
        if (!jurisdiction) {
            return res.status(404).json({ success: false, message: "Jurisdiction not found" });
        }
        return res.status(200).json({ success: true, jurisdiction });
    } catch (error) {
        return sendError(res, error, "Failed to update jurisdiction status");
    }
};

export const getRepresentativeAuditLogs = async (req, res) => {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    try {
        const logs = await AuditLog.find()
            .populate("actorId", "name email")
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();
        return res.status(200).json({ success: true, logs });
    } catch (error) {
        return sendError(res, error, "Failed to fetch audit logs");
    }
};
