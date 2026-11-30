import test from "node:test";
import assert from "node:assert/strict";
import { isHttpsUrl, isValidPolygonGeometry } from "../src/utils/geojson.utils.js";

const square = {
    type: "Polygon",
    coordinates: [[
        [77, 28],
        [78, 28],
        [78, 29],
        [77, 29],
        [77, 28],
    ]],
};

test("accepts a closed GeoJSON Polygon with longitude/latitude pairs", () => {
    assert.equal(isValidPolygonGeometry(square), true);
});

test("accepts a valid MultiPolygon", () => {
    assert.equal(isValidPolygonGeometry({
        type: "MultiPolygon",
        coordinates: [square.coordinates],
    }), true);
});

test("rejects unsupported, unclosed, or out-of-range geometries", () => {
    assert.equal(isValidPolygonGeometry({ type: "Point", coordinates: [77, 28] }), false);
    assert.equal(isValidPolygonGeometry({
        type: "Polygon",
        coordinates: [[[77, 28], [78, 28], [78, 29], [77, 29]]],
    }), false);
    assert.equal(isValidPolygonGeometry({
        type: "Polygon",
        coordinates: [[[181, 28], [78, 28], [78, 29], [181, 28]]],
    }), false);
});

test("requires HTTPS verification sources", () => {
    assert.equal(isHttpsUrl("https://example.gov.in/source"), true);
    assert.equal(isHttpsUrl("http://example.gov.in/source"), false);
    assert.equal(isHttpsUrl("not a URL"), false);
});
