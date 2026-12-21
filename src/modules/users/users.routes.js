import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { uploadSingleImage } from "../../middlewares/upload.middleware.js";
import {
  getMyProfileHandler,
  listStoreManagersHandler,
  updateMyProfileHandler,
  updateStoreManagerStatusHandler,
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

router.get(
  "/admin/store-managers",
  verifyToken,
  authorizeRoles("ADMIN"),
  listStoreManagersHandler
);

router.patch(
  "/admin/store-managers/:id/status",
  verifyToken,
  authorizeRoles("ADMIN"),
  updateStoreManagerStatusHandler
);

router.get(
  "/admin/me",
  verifyToken,
  authorizeRoles("ADMIN"),
  getMyProfileHandler
);

router.patch(
  "/admin/me",
  verifyToken,
  authorizeRoles("ADMIN"),
  updateMyProfileHandler
);

export default router;
