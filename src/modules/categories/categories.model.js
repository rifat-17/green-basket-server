import { db } from "../../config/db.js";
import { CATEGORIES_COLLECTION } from "./categories.constant.js";

export function getCategoriesCollection() {
  return db.collection(CATEGORIES_COLLECTION);
}

/**
 * Creates the categories collection with unique indexes on name and slug.
 */
export async function ensureCategoryIndexes() {
  const collection = getCategoriesCollection();

  await collection.createIndex(
    { name: 1 },
    { name: "unique_category_name", unique: true }
  );
  await collection.createIndex(
    { slug: 1 },
    { name: "unique_category_slug", unique: true }
  );

  return collection;
}
