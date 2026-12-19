import { db } from "../../config/db.js";
import { TRANSACTIONS_COLLECTION } from "./transactions.constant.js";

/**
 * Transaction document shape:
 * {
 *   _id: ObjectId,
 *   orderId: ObjectId,
 *   userId: ObjectId,
 *   stripeSessionId: string,
 *   stripePaymentIntentId: string | null,
 *   stripeEventId: string,
 *   amount: number,
 *   amountCents: number,
 *   currency: "usd",
 *   status: "SUCCEEDED" | "FAILED",
 *   paidAt: Date | null,
 *   createdAt: Date,
 *   updatedAt: Date
 * }
 */

export function getTransactionsCollection() {
  return db.collection(TRANSACTIONS_COLLECTION);
}

export async function ensureTransactionIndexes() {
  const collection = getTransactionsCollection();

  await Promise.all([
    collection.createIndex(
      { stripeSessionId: 1 },
      { name: "transactions_stripeSessionId", unique: true, sparse: true }
    ),
    collection.createIndex(
      { stripeEventId: 1 },
      { name: "transactions_stripeEventId", unique: true, sparse: true }
    ),
    collection.createIndex(
      { orderId: 1, createdAt: -1 },
      { name: "transactions_orderId_createdAt" }
    ),
    collection.createIndex(
      { userId: 1, createdAt: -1 },
      { name: "transactions_userId_createdAt" }
    ),
  ]);

  return collection;
}
