import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  assignManagerHandler,
  createStoreHandler,
  listAdminStoresHandler,
  listPublicStoresHandler,
} from "./stores.controller.js";

const router = Router();

router.get("/", listPublicStoresHandler);

router.get(
  "/admin",
  verifyToken,
  authorizeRoles("ADMIN"),
  listAdminStoresHandler
);

router.post(
  "/",
  verifyToken,
  authorizeRoles("ADMIN"),
  createStoreHandler
);

router.patch(
  "/:id/manager",
  verifyToken,
  authorizeRoles("ADMIN"),
  assignManagerHandler
);

export default router;
