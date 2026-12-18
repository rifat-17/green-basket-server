import { Router } from "express";

import authRoutes from "../modules/auth/auth.routes.js";
import storeRoutes from "../modules/stores/stores.routes.js";

const router = Router();

router.use("/auth", authRoutes);
router.use("/stores", storeRoutes);

// Feature routes will be mounted here, e.g.:
// router.use("/users", userRoutes);

export default router;
