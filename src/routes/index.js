import { Router } from "express";

import authRoutes from "../modules/auth/auth.routes.js";

const router = Router();

router.use("/auth", authRoutes);

// Feature routes will be mounted here, e.g.:
// router.use("/users", userRoutes);

export default router;
