import test from "node:test";
import assert from "node:assert/strict";
import {
    buildJurisdictionMatchGroups,
    buildRepresentativeMatches,
    createMappingWarnings,
    getMappingStatus,
    parseCoordinate,
} from "../src/utils/representative-mapping.utils.js";

const wardOne = { _id: "ward-1", kind: "ward", departmentAssociations: [] };
const wardTwo = { _id: "ward-2", kind: "ward", departmentAssociations: [] };

test("reports missing jurisdiction data without assigning a representative", () => {
    const groups = buildJurisdictionMatchGroups([]);
    assert.equal(getMappingStatus(groups), "unavailable");
    assert.equal(groups.find((group) => group.kind === "ward").status, "unavailable");
    assert.ok(createMappingWarnings(groups).some((warning) =>
        warning.code === "jurisdiction_data_unavailable"
    ));
});

test("marks same-level overlap ambiguous and does not attach a representative", () => {
    const groups = buildJurisdictionMatchGroups([wardOne, wardTwo]);
    const matches = buildRepresentativeMatches(groups, [{
        _id: "rep-1",
        name: "Official",
        officeType: "Ward Councillor",
        jurisdictionIds: ["ward-1"],
        officialContacts: [],
    }], "Road");
    const ward = matches.find((group) => group.kind === "ward");

    assert.equal(ward.status, "ambiguous");
    assert.deepEqual(ward.representatives, []);
    assert.ok(createMappingWarnings(matches).some((warning) =>
        warning.code === "ambiguous_jurisdiction"
    ));
});

test("returns only verified official contacts for a uniquely matched jurisdiction", () => {
    const groups = buildJurisdictionMatchGroups([wardOne]);
    const matches = buildRepresentativeMatches(groups, [{
        _id: "rep-1",
        name: "Official",
        officeType: "Ward Councillor",
        jurisdictionIds: ["ward-1"],
        officialContacts: [
            { type: "email", value: "official@example.gov.in", isVerified: true },
            { type: "email", value: "unverified@example.gov.in", isVerified: false },
        ],
    }], "Road");
    const ward = matches.find((group) => group.kind === "ward");

    assert.equal(ward.status, "matched");
    assert.deepEqual(ward.representatives[0].officialContacts, [
        { type: "email", value: "official@example.gov.in" },
    ]);
});

test("rejects empty and non-decimal coordinates", () => {
    assert.equal(parseCoordinate(""), null);
    assert.equal(parseCoordinate("  "), null);
    assert.equal(parseCoordinate("0x10"), null);
    assert.equal(parseCoordinate("28.4"), 28.4);
});
