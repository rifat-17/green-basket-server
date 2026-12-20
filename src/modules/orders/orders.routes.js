import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  createOrderHandler,
  getCustomerOrderStatusHandler,
} from "./orders.controller.js";

const router = Router();

router.post(
  "/",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  createOrderHandler
);

router.get(
  "/:orderId",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getCustomerOrderStatusHandler
);

export default router;
