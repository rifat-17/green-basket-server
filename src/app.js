import express from "express";
import cors from "cors";

import { corsOptions } from "./config/cors.config.js";
import { initializeDatabase } from "./config/db-initialization.js";
import apiRouter from "./routes/index.js";
import { notFoundHandler } from "./middlewares/notFound.middleware.js";
import { errorHandler } from "./middlewares/error.middleware.js";

const app = express();

app.use(cors(corsOptions));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "GreenBasket API is healthy",
  });
});

async function ensureDatabaseInitialized(req, res, next) {
  try {
    await initializeDatabase();
    next();
  } catch (error) {
    next(error);
  }
}

app.use("/api/v1", ensureDatabaseInitialized, apiRouter);

app.get('/', (req ,res) => {
  res.send('Hello Green Basket!');
});

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
