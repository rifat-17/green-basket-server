import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { createOrderHandler } from "./orders.controller.js";

const router = Router();

router.post(
  "/",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  createOrderHandler
);

export default router;
