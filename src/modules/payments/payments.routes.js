import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { createCheckoutSessionHandler } from "./payments.controller.js";

const router = Router();

router.post(
  "/checkout-session",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  createCheckoutSessionHandler
);

export default router;
