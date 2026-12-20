import { db } from "../../config/db.js";
import {
  PAYMENTS_COLLECTION,
  PAYMENT_SESSION_STATUS,
} from "./payments.constant.js";

/**
 * Payment checkout record shape:
 * {
 *   _id: ObjectId,
 *   orderId: ObjectId,
 *   userId: ObjectId,
 *   stripeSessionId: string,
 *   checkoutUrl: string,
 *   amount: number,
 *   amountCents: number,
 *   currency: "usd",
 *   status: "PENDING" | "EXPIRED",
 *   createdAt: Date,
 *   updatedAt: Date
 * }
 */

export function getPaymentsCollection() {
  return db.collection(PAYMENTS_COLLECTION);
}

export async function ensurePaymentIndexes() {
  const collection = getPaymentsCollection();

  await Promise.all([
    collection.createIndex(
      { orderId: 1, status: 1 },
      { name: "payments_orderId_status" }
    ),
    collection.createIndex(
      { stripeSessionId: 1 },
      { name: "payments_stripeSessionId", unique: true, sparse: true }
    ),
    collection.createIndex(
      { userId: 1, createdAt: -1 },
      { name: "payments_userId_createdAt" }
    ),
    collection.createIndex(
      { orderId: 1 },
      {
        name: "payments_orderId_pending_unique",
        unique: true,
        partialFilterExpression: { status: PAYMENT_SESSION_STATUS.PENDING },
      }
    ),
  ]);

  return collection;
}
