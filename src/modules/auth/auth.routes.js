import { Router } from "express";

import { verifyToken } from "../../middlewares/auth.middleware.js";
import { getCurrentUser } from "./auth.controller.js";

const router = Router();

router.get("/me", verifyToken, getCurrentUser);

export default router;
