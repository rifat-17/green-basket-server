import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { addCartItemHandler } from "./carts.controller.js";

const router = Router();

router.post(
  "/items",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  addCartItemHandler
);

export default router;
