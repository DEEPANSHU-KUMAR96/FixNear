
import mongoose from "mongoose";

const escalationLevelSchema = new mongoose.Schema(
    {
        level: {
            type: Number,
            required: true,
            min: 1,
        },
        afterHours: {
            type: Number,
            required: true,
            min: 1,
        },
        targetOfficeTypes: [{
            type: String,
            enum: [
                "Ward Councillor",
                "MLA",
                "MP",
                "Municipal Officer",
                "Department Officer",
            ],
        }],
    },
    { _id: false }
);

const escalationRuleSchema = new mongoose.Schema(
    {
        category: {
            type: String,
            required: true,
            enum: [
                "Garbage",
                "Road",
                "Streetlight",
                "Water",
                "Pothole",
                "Sanitation",
            ],
        },

        priority: {
            type: String,
            required: true,
            enum: ["Low", "Medium", "High"],
        },

        slaHours: {
            type: Number,
            required: true,
            min: 1,
        },

        escalationLevels: {
            type: [escalationLevelSchema],
            default: [],
        },

        isActive: {
            type: Boolean,
            default: true,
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

escalationRuleSchema.index(
    { category: 1, priority: 1 },
    { unique: true }
);

const EscalationRule = mongoose.model(
    "EscalationRule",
    escalationRuleSchema
);

export default EscalationRule;
