import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { addCartItemHandler, getCartHandler } from "./carts.controller.js";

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

export default router;
