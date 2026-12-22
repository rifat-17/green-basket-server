import { Router } from "express";

import { authorizeRoles, verifyToken } from "../../middlewares/auth.middleware.js";
import { aiAssistantRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import { chatWithAssistantHandler } from "./ai-assistant.controller.js";

const router = Router();

router.post(
  "/chat",
  verifyToken,
  authorizeRoles("CUSTOMER"),
  aiAssistantRateLimiter,
  chatWithAssistantHandler
);

export default router;
