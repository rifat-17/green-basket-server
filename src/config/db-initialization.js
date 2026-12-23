import { connectToMongoDB } from "./db.js";
import { ensureCartIndexes } from "../modules/carts/carts.model.js";
import { ensureCategoryIndexes } from "../modules/categories/categories.model.js";
import { ensureOrderIndexes } from "../modules/orders/orders.model.js";
import { ensurePaymentIndexes } from "../modules/payments/payments.model.js";
import { ensureStoreIndexes } from "../modules/stores/stores.model.js";

const defaultInitializationSteps = [
  connectToMongoDB,
  ensureStoreIndexes,
  ensureCategoryIndexes,
  ensureCartIndexes,
  ensureOrderIndexes,
  ensurePaymentIndexes,
];

export function createDatabaseInitializer({
  steps = defaultInitializationSteps,
} = {}) {
  let initializationPromise = null;

  return function initializeDatabase() {
    if (!initializationPromise) {
      initializationPromise = (async () => {
        for (const step of steps) {
          await step();
        }
      })().catch((error) => {
        initializationPromise = null;
        throw error;
      });
    }

    return initializationPromise;
  };
}

export const initializeDatabase = createDatabaseInitializer();
