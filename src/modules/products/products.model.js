import { db } from "../../config/db.js";
import { PRODUCTS_COLLECTION } from "./products.constant.js";

export function getProductsCollection() {
  return db.collection(PRODUCTS_COLLECTION);
}
