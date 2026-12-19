import express from "express";
import cors from "cors";

import { corsOptions } from "./config/cors.config.js";
import apiRouter from "./routes/index.js";
import { stripeWebhookHandler } from "./modules/payments/payments.controller.js";
import { notFoundHandler } from "./middlewares/notFound.middleware.js";
import { errorHandler } from "./middlewares/error.middleware.js";

const app = express();

app.use(cors(corsOptions));

// Stripe webhook requires the unparsed raw request body for signature verification.
app.post(
  "/api/v1/payments/webhook",
  express.raw({ type: "application/json" }),
  stripeWebhookHandler
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "GreenBasket API is healthy",
  });
});

app.use("/api/v1", apiRouter);

app.get('/', (req ,res) => {
  res.send('Hello Green Basket!');
});

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
