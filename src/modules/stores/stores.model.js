import { db } from "../../config/db.js";
import { STORES_COLLECTION } from "./stores.constant.js";

export function getStoresCollection() {
  return db.collection(STORES_COLLECTION);
}

/**
 * Creates the stores collection and a unique partial index on managerId for
 * ObjectId values only, so unassigned stores (managerId: null) never collide.
 */
export async function ensureStoreIndexes() {
  const collection = getStoresCollection();

  await collection.createIndex(
    { managerId: 1 },
    {
      name: "unique_managerId",
      unique: true,
      partialFilterExpression: { managerId: { $type: "objectId" } },
    }
  );

  return collection;
}
