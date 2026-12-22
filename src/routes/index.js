import { Router } from "express";

import aiAssistantRoutes from "../modules/ai-assistant/ai-assistant.routes.js";
import analyticsRoutes from "../modules/analytics/analytics.routes.js";
import authRoutes from "../modules/auth/auth.routes.js";
import cartRoutes from "../modules/carts/carts.routes.js";
import categoryRoutes from "../modules/categories/categories.routes.js";
import orderRoutes from "../modules/orders/orders.routes.js";
import paymentRoutes from "../modules/payments/payments.routes.js";
import productRoutes from "../modules/products/products.routes.js";
import storeRoutes from "../modules/stores/stores.routes.js";
import userRoutes from "../modules/users/users.routes.js";

const router = Router();

router.use("/ai-assistant", aiAssistantRoutes);
router.use("/analytics", analyticsRoutes);
router.use("/auth", authRoutes);
router.use("/categories", categoryRoutes);
router.use("/carts", cartRoutes);
router.use("/orders", orderRoutes);
router.use("/payments", paymentRoutes);
router.use("/products", productRoutes);
router.use("/stores", storeRoutes);
router.use("/users", userRoutes);

export default router;
