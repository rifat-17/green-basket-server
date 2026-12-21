import { db } from "../../config/db.js";
import {
  ORDERS_COLLECTION,
  ORDER_STATUS,
  PAYMENT_STATUS,
} from "./orders.constant.js";

/**
 * Order document shape:
 * {
 *   _id: ObjectId,
 *   userId: ObjectId,
 *   deliveryInfo: { customerName: string, contactNumber: string, address: string },
 *   items: [{ productId: ObjectId, name: string, price: number, quantity: number, subtotal: number }],
 *   totalAmount: number,
 *   orderStatus: "PENDING",
 *   storeStatuses: { [storeId]: "PROCESSING" },
 *   statusVersion: number,
 *   paymentStatus: "UNPAID",
 *   createdAt: Date,
 *   updatedAt: Date
 * }
 */

export function getOrdersCollection() {
  return db.collection(ORDERS_COLLECTION);
}

export async function ensureOrderIndexes() {
  const collection = getOrdersCollection();

  await collection.createIndex(
    { userId: 1, createdAt: -1 },
    { name: "orders_userId_createdAt" }
  );

  await collection.createIndex(
    { userId: 1, cartFingerprint: 1 },
    {
      name: "orders_userId_cartFingerprint_pending_unpaid_unique",
      unique: true,
      partialFilterExpression: {
        orderStatus: ORDER_STATUS.PENDING,
        paymentStatus: PAYMENT_STATUS.UNPAID,
        cartFingerprint: { $type: "string" },
      },
    }
  );

  return collection;
}
