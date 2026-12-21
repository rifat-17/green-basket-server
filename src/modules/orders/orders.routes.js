import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  cancelCustomerOrderHandler,
  createOrderHandler,
  getCustomerOrdersHandler,
  getCustomerOrderStatusHandler,
  getStoreOrdersHandler,
  updateStoreOrderStatusHandler,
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

router.get(
  "/store-orders",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  getStoreOrdersHandler
);

router.patch(
  "/:orderId/status",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  updateStoreOrderStatusHandler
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
