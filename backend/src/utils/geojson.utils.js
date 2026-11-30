const isPosition = (position) =>
    Array.isArray(position) &&
    position.length === 2 &&
    Number.isFinite(position[0]) &&
    Number.isFinite(position[1]) &&
    position[0] >= -180 &&
    position[0] <= 180 &&
    position[1] >= -90 &&
    position[1] <= 90;

const isClosedLinearRing = (ring) =>
    Array.isArray(ring) &&
    ring.length >= 4 &&
    ring.every(isPosition) &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1];

export const isValidPolygonGeometry = (geometry) => {
    if (!geometry || typeof geometry !== "object") return false;

    if (geometry.type === "Polygon") {
        return Array.isArray(geometry.coordinates) &&
            geometry.coordinates.length > 0 &&
            geometry.coordinates.every(isClosedLinearRing);
    }

    if (geometry.type === "MultiPolygon") {
        return Array.isArray(geometry.coordinates) &&
            geometry.coordinates.length > 0 &&
            geometry.coordinates.every((polygon) =>
                Array.isArray(polygon) &&
                polygon.length > 0 &&
                polygon.every(isClosedLinearRing)
            );
    }

    return false;
};

export const isHttpsUrl = (value) => {
    if (typeof value !== "string") return false;
    try {
        return new URL(value).protocol === "https:";
    } catch {
        return false;
    }
};
