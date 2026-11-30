import { Router } from "express";
import { lookupRepresentatives } from "../controllers/representative.controller.js";

const router = Router();

router.get("/lookup", lookupRepresentatives);

export default router;
