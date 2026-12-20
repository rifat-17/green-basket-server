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

export default router;
