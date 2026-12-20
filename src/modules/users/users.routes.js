import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { uploadSingleImage } from "../../middlewares/upload.middleware.js";
import {
  getMyProfileHandler,
  updateMyProfileHandler,
  uploadMyProfileImageHandler,
} from "./users.controller.js";

const router = Router();

router.get(
  "/me",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  getMyProfileHandler
);

router.patch(
  "/me",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  updateMyProfileHandler
);

router.post(
  "/me/image",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  uploadSingleImage("image"),
  uploadMyProfileImageHandler
);

router.get(
  "/store-manager/me",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  getMyProfileHandler
);

router.patch(
  "/store-manager/me",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  updateMyProfileHandler
);

router.post(
  "/store-manager/me/image",
  verifyToken,
  authorizeRoles("STORE_MANAGER"),
  uploadSingleImage("image"),
  uploadMyProfileImageHandler
);

export default router;
