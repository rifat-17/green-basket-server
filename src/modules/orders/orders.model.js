import { db } from "../../config/db.js";
import { ORDERS_COLLECTION } from "./orders.constant.js";

/**
 * Order document shape:
 * {
 *   _id: ObjectId,
 *   userId: ObjectId,
 *   deliveryInfo: { customerName: string, contactNumber: string, address: string },
 *   items: [{ productId: ObjectId, name: string, price: number, quantity: number, subtotal: number }],
 *   totalAmount: number,
 *   orderStatus: "PENDING",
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

  return collection;
}
