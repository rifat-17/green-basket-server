import { Router } from "express";

import {
  authorizeRoles,
  verifyToken,
} from "../../middlewares/auth.middleware.js";
import {
  getAdminOverviewHandler,
  getStoreManagerOverviewHandler,
} from "./analytics.controller.js";

const router = Router();

router.get(
  "/admin/overview",
  verifyToken,
  authorizeRoles("ADMIN"),
  getAdminOverviewHandler
);

router.get(
  "/store-manager/overview",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  getStoreManagerOverviewHandler
);

router.get(
  "/store-manager",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  getStoreManagerOverviewHandler
);

export default router;
