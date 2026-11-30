import Jurisdiction from "../models/jurisdiction.model.js";
import Representative from "../models/representative.model.js";
import {
    buildJurisdictionMatchGroups,
    buildRepresentativeMatches,
    createMappingWarnings,
    getMappingStatus,
} from "../utils/representative-mapping.utils.js";

const officeTypes = [
    "Ward Councillor",
    "MLA",
    "MP",
    "Municipal Officer",
    "Department Officer",
];

export const lookupRepresentativesForPoint = async ({ latitude, longitude, category }) => {
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
        const error = new TypeError("Latitude must be between -90 and 90");
        error.statusCode = 400;
        throw error;
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        const error = new TypeError("Longitude must be between -180 and 180");
        error.statusCode = 400;
        throw error;
    }

    const jurisdictions = await Jurisdiction.find({
        status: "active",
        geometry: {
            $geoIntersects: {
                $geometry: {
                    type: "Point",
                    coordinates: [longitude, latitude],
                },
            },
        },
    })
        .select("code name kind departmentAssociations")
        .lean();

    const jurisdictionGroups = buildJurisdictionMatchGroups(jurisdictions);
    const matchedJurisdictionIds = jurisdictionGroups
        .filter((group) => group.status === "matched")
        .map((group) => group.jurisdictions[0]._id);

    const representatives = matchedJurisdictionIds.length
        ? await Representative.find({
            status: "active",
            verificationStatus: "verified",
            officeType: { $in: officeTypes },
            jurisdictionIds: { $in: matchedJurisdictionIds },
        })
            .select("name officeType officialTitle jurisdictionIds departmentAssociations officialContacts")
            .lean()
        : [];

    const matches = buildRepresentativeMatches(
        jurisdictionGroups,
        representatives,
        category
    );
    return {
        mappingStatus: getMappingStatus(matches),
        matches,
        warnings: createMappingWarnings(matches),
    };
};
