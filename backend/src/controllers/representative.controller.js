import {
    ISSUE_CATEGORIES,
    parseCoordinate,
} from "../utils/representative-mapping.utils.js";
import { lookupRepresentativesForPoint } from "../services/representative-mapping.service.js";

export const lookupRepresentatives = async (req, res) => {
    const latitude = parseCoordinate(req.query.lat);
    const longitude = parseCoordinate(req.query.lng);
    const category = req.query.category;

    if (
        latitude === null ||
        longitude === null
    ) {
        return res.status(400).json({
            success: false,
            message: "Valid latitude and longitude query parameters are required",
        });
    }
    if (typeof category !== "string" || !ISSUE_CATEGORIES.includes(category)) {
        return res.status(400).json({
            success: false,
            message: "A valid issue category is required",
        });
    }

    try {
        const result = await lookupRepresentativesForPoint({
            latitude,
            longitude,
            category,
        });
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        if (error.statusCode === 400) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error("Representative lookup failed:", error);
        return res.status(500).json({
            success: false,
            message: "Representative lookup is temporarily unavailable",
        });
    }
};
