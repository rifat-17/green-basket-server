import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  getMyProfileHandler,
  updateMyProfileHandler,
} from "./users.controller.js";

const router = Router();

router.get(
  "/me",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getMyProfileHandler
);

router.patch(
  "/me",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  updateMyProfileHandler
);

export default router;
