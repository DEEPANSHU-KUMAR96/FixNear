import test from "node:test";
import assert from "node:assert/strict";
import {
    createSharedSnapshot,
    normalizeWhatsAppNumber,
    validateConsent,
} from "../src/utils/issue-share.utils.js";

test("requires explicit consent and rejects fields outside the consent list", () => {
    assert.equal(validateConsent({ confirmed: false, fields: ["title"] }), null);
    assert.equal(validateConsent({ confirmed: true, fields: ["createdBy"] }), null);
    assert.equal(validateConsent({ confirmed: true, fields: ["title", "title"] }), null);
    assert.deepEqual(validateConsent({ confirmed: true, fields: ["title", "location"] }), [
        "title",
        "location",
    ]);
});

test("snapshots only fields the citizen selected", () => {
    const snapshot = createSharedSnapshot({
        title: "Road damage",
        location: "Faridabad",
        description: "Personal information not selected",
        createdBy: "private-user-id",
        image: "https://images.example/image.jpg",
    }, ["title"]);

    assert.deepEqual(snapshot, { title: "Road damage" });
});

test("accepts only international WhatsApp numbers", () => {
    assert.equal(normalizeWhatsAppNumber("+91 98765-43210"), "919876543210");
    assert.equal(normalizeWhatsAppNumber("9876543210"), null);
    assert.equal(normalizeWhatsAppNumber("+0123456789"), null);
});
