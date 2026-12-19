import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { uploadSingleImage } from "../../middlewares/upload.middleware.js";
import {
  createProductHandler,
  getProductHandler,
  listMyProductsHandler,
  listProductsHandler,
  updateProductHandler,
} from "./products.controller.js";

const router = Router();

router.get("/", listProductsHandler);
router.get(
  "/my-products",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  listMyProductsHandler
);
router.get("/:id", getProductHandler);

router.post(
  "/",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  uploadSingleImage("image"),
  createProductHandler
);

router.patch(
  "/:id",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  uploadSingleImage("image"),
  updateProductHandler
);

export default router;
