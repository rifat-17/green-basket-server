import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  createCheckoutSessionHandler,
  verifyCheckoutSessionHandler,
} from "./payments.controller.js";

const router = Router();

router.post(
  "/checkout-session",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  createCheckoutSessionHandler
);

router.post(
  "/verify-session",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  verifyCheckoutSessionHandler
);

export default router;
