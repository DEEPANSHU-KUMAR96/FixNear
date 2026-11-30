export const JURISDICTION_KINDS = [
    "ward",
    "assembly",
    "parliamentary",
    "municipal",
    "department",
];

const OFFICE_TYPE_BY_KIND = {
    ward: "Ward Councillor",
    assembly: "MLA",
    parliamentary: "MP",
    municipal: "Municipal Officer",
    department: "Department Officer",
};

export const ISSUE_CATEGORIES = [
    "Garbage",
    "Road",
    "Streetlight",
    "Water",
    "Pothole",
    "Sanitation",
];

export const parseCoordinate = (value) => {
    if (
        typeof value !== "string" ||
        !/^-?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())
    ) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
};

const categoryMatches = (values, category) =>
    Array.isArray(values) &&
    values.some((value) => value?.toLowerCase() === category.toLowerCase());

export const buildJurisdictionMatchGroups = (jurisdictions) => {
    const groups = JURISDICTION_KINDS.map((kind) => {
        const matches = jurisdictions.filter((item) => item.kind === kind);
        if (matches.length === 0) {
            return { kind, status: "unavailable", jurisdictions: [] };
        }
        if (matches.length > 1) {
            return { kind, status: "ambiguous", jurisdictions: matches };
        }
        return { kind, status: "matched", jurisdictions: matches };
    });

    return groups;
};

export const buildRepresentativeMatches = (groups, representatives, category) =>
    groups.map((group) => {
        if (group.status !== "matched") {
            return { ...group, representatives: [] };
        }

        const jurisdiction = group.jurisdictions[0];
        const matchingRepresentatives = representatives
            .filter((representative) =>
                representative.officeType === OFFICE_TYPE_BY_KIND[group.kind] &&
                representative.jurisdictionIds.some((id) => String(id) === String(jurisdiction._id)) &&
                (group.kind !== "department" ||
                    (categoryMatches(jurisdiction.departmentAssociations?.flatMap((item) => item.categories), category) &&
                        representative.departmentAssociations?.some((association) =>
                            categoryMatches(association.categories, category)
                        )))
            )
            .map((representative) => ({
                id: representative._id,
                name: representative.name,
                officeType: representative.officeType,
                officialTitle: representative.officialTitle || "",
                officialContacts: representative.officialContacts
                    .filter((contact) => contact.isVerified)
                    .map(({ type, value }) => ({ type, value })),
            }));

        return { ...group, representatives: matchingRepresentatives };
    });

export const getMappingStatus = (groups) => {
    const matched = groups.some((group) => group.status === "matched");
    const incomplete = groups.some((group) => group.status !== "matched");
    if (!matched) return "unavailable";
    return incomplete ? "partial" : "available";
};

export const createMappingWarnings = (groups) => groups.flatMap((group) => {
    if (group.status === "unavailable") {
        return [{
            code: "jurisdiction_data_unavailable",
            jurisdictionKind: group.kind,
            message: `No active ${group.kind} boundary data is available.`,
        }];
    }
    if (group.status === "ambiguous") {
        return [{
            code: "ambiguous_jurisdiction",
            jurisdictionKind: group.kind,
            message: `The point matches multiple ${group.kind} boundaries; no representative was assigned for this level.`,
        }];
    }
    if (!group.representatives?.length) {
        return [{
            code: "no_verified_representative",
            jurisdictionKind: group.kind,
            message: `No active, verified representative is associated with the matched ${group.kind} boundary.`,
        }];
    }
    return [];
});
