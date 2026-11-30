import mongoose from "mongoose";

const jurisdictionSourceSchema = new mongoose.Schema(
    {
        label: { type: String, required: true, trim: true, maxlength: 160 },
        url: { type: String, required: true, trim: true, maxlength: 2048 },
        version: { type: String, trim: true, maxlength: 100 },
        effectiveFrom: { type: Date, default: null },
        effectiveTo: { type: Date, default: null },
        importedAt: { type: Date, default: Date.now },
    },
    { _id: false }
);

const jurisdictionSchema = new mongoose.Schema(
    {
        code: { type: String, required: true, trim: true, maxlength: 80 },
        name: { type: String, required: true, trim: true, maxlength: 160 },
        kind: {
            type: String,
            enum: ["ward", "assembly", "parliamentary", "municipal", "department"],
            required: true,
        },
        geometry: { type: mongoose.Schema.Types.Mixed, required: true },
        source: { type: jurisdictionSourceSchema, required: true },
        parentId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Jurisdiction",
            default: null,
        },
        departmentAssociations: [{
            name: { type: String, required: true, trim: true, maxlength: 160 },
            categories: [{ type: String, trim: true, maxlength: 80 }],
        }],
        status: {
            type: String,
            enum: ["draft", "active", "suspended"],
            default: "draft",
            index: true,
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
    },
    { timestamps: true }
);

jurisdictionSchema.index(
    { kind: 1, code: 1 },
    { unique: true, name: "unique_jurisdiction_kind_code" }
);
jurisdictionSchema.index({ geometry: "2dsphere" });

const Jurisdiction = mongoose.model("Jurisdiction", jurisdictionSchema);

export default Jurisdiction;
