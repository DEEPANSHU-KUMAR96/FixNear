import mongoose from "mongoose";

const sourceSchema = new mongoose.Schema(
    {
        label: { type: String, required: true, trim: true, maxlength: 160 },
        url: { type: String, required: true, trim: true, maxlength: 2048 },
    },
    { _id: false }
);

const officialContactSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            enum: ["email", "phone", "website"],
            required: true,
        },
        value: { type: String, required: true, trim: true, maxlength: 320 },
        isVerified: { type: Boolean, default: false },
        verificationSource: { type: sourceSchema, default: undefined },
        verifiedAt: { type: Date, default: null },
        verifiedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
        },
    },
    { timestamps: true }
);

const departmentAssociationSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 160 },
        categories: [{ type: String, trim: true, maxlength: 80 }],
    },
    { _id: false }
);

const representativeSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 160 },
        officeType: {
            type: String,
            enum: [
                "Ward Councillor",
                "MLA",
                "MP",
                "Municipal Officer",
                "Department Officer",
            ],
            required: true,
        },
        officialTitle: { type: String, trim: true, maxlength: 160 },
        party: { type: String, trim: true, maxlength: 120 },
        jurisdictionIds: [{
            type: mongoose.Schema.Types.ObjectId,
            ref: "Jurisdiction",
        }],
        departmentAssociations: [departmentAssociationSchema],
        officialContacts: [officialContactSchema],
        verificationStatus: {
            type: String,
            enum: ["unverified", "verified"],
            default: "unverified",
            index: true,
        },
        verificationSource: { type: sourceSchema, default: undefined },
        verifiedAt: { type: Date, default: null },
        verifiedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
        },
        status: {
            type: String,
            enum: ["active", "suspended"],
            default: "active",
            index: true,
        },
        suspensionReason: { type: String, trim: true, maxlength: 500 },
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

representativeSchema.index({ jurisdictionIds: 1, officeType: 1, status: 1 });

const Representative = mongoose.model("Representative", representativeSchema);

export default Representative;
