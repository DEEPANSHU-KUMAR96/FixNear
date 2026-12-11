import dotenv from "dotenv";
dotenv.config();

if (!process.env.PORT) {
    throw new Error("PORT is not defined");
}

if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is not defined")
}

if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not defined")
}

if (!process.env.JWT_REFRESH_SECRET) {
    throw new Error("JWT_REFRESH_SECRET is not defined")
}
if (!process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error("GOOGLE_CLIENT_SECRET is not defined")
}
if (!process.env.GOOGLE_CLIENT_ID) {
    throw new Error("GOOGLE_CLIENT_ID is not defined")
}
if (!process.env.FRONTEND_URL) {
    throw new Error("FRONTEND_URL is not defined")
}
if (!process.env.GOOGLE_REDIRECT_URI) {
    throw new Error("GOOGLE_REDIRECT_URI is not defined")
}
if(!process.env.IMAGEKIT_PUBLIC_KEY) {
    throw new Error("IMAGEKIT_PUBLIC_KEY is not defined")
}
if(!process.env.IMAGEKIT_PRIVATE_KEY) {
    throw new Error("IMAGEKIT_PRIVATE_KEY is not defined")
}
if(!process.env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not defined")
}
if(!process.env.GROQ_MODEL){
    throw new Error("GROQ_MODEL is not defined")
}
if(!process.env.GMAIL_REFRESH_TOKEN){
    throw new Error("GMAIL_REFRESH_TOKEN is not defined")
}
if(!process.env.GMAIL_SENDER_EMAIL){
    throw new Error("GMAIL_SENDER_EMAIL is not defined")
}

export const config = {
    PORT: process.env.PORT,
    MONGO_URI: process.env.MONGO_URI,
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI || "http://localhost:3000/api/auth/google/callback",
    IMAGEKIT_PUBLIC_KEY: process.env.IMAGEKIT_PUBLIC_KEY?.trim(),
    IMAGEKIT_PRIVATE_KEY: process.env.IMAGEKIT_PRIVATE_KEY?.trim(),
    GROQ_API_KEY: process.env.GROQ_API_KEY?.trim(),
    GROQ_MODEL: process.env.GROQ_MODEL,
    GMAIL_REFRESH_TOKEN: process.env.GMAIL_REFRESH_TOKEN,
    GMAIL_SENDER_EMAIL: process.env.GMAIL_SENDER_EMAIL,
    FRONTEND_URL: process.env.FRONTEND_URL || "http://localhost:5173",
    NODE_ENV: process.env.NODE_ENV || "development",
};
