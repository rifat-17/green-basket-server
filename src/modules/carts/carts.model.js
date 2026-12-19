import { db } from "../../config/db.js";
import { CARTS_COLLECTION } from "./carts.constant.js";

/**
 * Cart document shape:
 * {
 *   _id: ObjectId,
 *   userId: ObjectId,
 *   items: [{ productId: ObjectId, quantity: number }],
 *   createdAt: Date,
 *   updatedAt: Date
 * }
 */

export function getCartsCollection() {
  return db.collection(CARTS_COLLECTION);
}

/**
 * Creates the carts collection with a unique index on userId so each customer
 * can have exactly one cart document.
 */
export async function ensureCartIndexes() {
  const collection = getCartsCollection();

  await collection.createIndex(
    { userId: 1 },
    { name: "unique_cart_userId", unique: true }
  );

  return collection;
}
