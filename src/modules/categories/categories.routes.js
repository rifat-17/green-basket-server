import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import {
  createCategoryHandler,
  listCategoriesHandler,
} from "./categories.controller.js";

const router = Router();

router.get("/", listCategoriesHandler);

router.post(
  "/",
  verifyToken,
  authorizeRoles("ADMIN"),
  createCategoryHandler
);

export default router;
