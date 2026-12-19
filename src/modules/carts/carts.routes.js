import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  addCartItemHandler,
  getCartHandler,
  removeCartItemHandler,
  updateCartItemHandler,
} from "./carts.controller.js";

const router = Router();

router.get(
  "/",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getCartHandler
);

router.post(
  "/items",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  addCartItemHandler
);

router.patch(
  "/items/:productId",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  updateCartItemHandler
);

router.delete(
  "/items/:productId",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  removeCartItemHandler
);

export default router;
