import test from "node:test";
import assert from "node:assert/strict";
import { toPublicIssueView } from "../src/utils/issue-view.utils.js";

test("public issue view preserves its image but strips private issue and voter data", () => {
    const view = toPublicIssueView({
        _id: "issue-id",
        title: "Street light",
        image: "https://images.example/streetlight.jpg",
        createdBy: "citizen-id",
        geoLocation: { type: "Point", coordinates: [77.3, 28.4] },
        representativeContext: { matches: ["private mapping"] },
        upvotes: ["supporter-id"],
        upvotesCount: 1,
    }, "supporter-id");

    assert.equal(view.image, "https://images.example/streetlight.jpg");
    assert.equal(view.isUpvoted, true);
    assert.equal(view.upvotesCount, 1);
    assert.equal("createdBy" in view, false);
    assert.equal("geoLocation" in view, false);
    assert.equal("representativeContext" in view, false);
    assert.equal("upvotes" in view, false);
});
