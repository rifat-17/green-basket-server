import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  cancelCustomerOrderHandler,
  createOrderHandler,
  getCustomerOrdersHandler,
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
  "/",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getCustomerOrdersHandler
);

router.patch(
  "/:orderId/cancel",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  cancelCustomerOrderHandler
);

router.get(
  "/:orderId",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getCustomerOrderStatusHandler
);

export default router;
