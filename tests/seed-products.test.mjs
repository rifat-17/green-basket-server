import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ObjectId } from "mongodb";

import {
  assertNotProduction,
  buildSeedProductDocument,
  normalizeProductName,
  SEED_PRODUCTS,
  validateSeedProduct,
} from "../src/scripts/seed-products.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test("assertNotProduction blocks production environments", () => {
  assert.throws(() => assertNotProduction("production"), /production/i);
  assert.throws(() => assertNotProduction("PROD"), /production/i);
  assert.doesNotThrow(() => assertNotProduction("development"));
  assert.doesNotThrow(() => assertNotProduction("test"));
});

test("normalizeProductName trims and lowercases product names", () => {
  assert.equal(normalizeProductName("  Fazli Mango  "), "fazli mango");
  assert.equal(normalizeProductName("Bogura Lychee"), "bogura lychee");
});

test("all SEED_PRODUCTS pass product validation and reference local image files", () => {
  assert.ok(SEED_PRODUCTS.length > 0);

  for (const seed of SEED_PRODUCTS) {
    const validated = validateSeedProduct(seed);
    assert.equal(validated.name, seed.name);
    assert.ok(validated.imageFile.endsWith(".jpg"));
  }
});

test("buildSeedProductDocument maps Cloudinary and store/category fields", () => {
  const validatedSeed = validateSeedProduct(SEED_PRODUCTS[0]);
  const category = { _id: new ObjectId(), name: "Fruits" };
  const store = { _id: new ObjectId(), name: "GreenBasket Dhaka" };
  const uploadedImage = {
    secure_url: "https://res.cloudinary.com/demo/image/upload/v1/greenbasket/products/mango.jpg",
    public_id: "greenbasket/products/mango",
  };
  const now = new Date("2026-12-21T00:00:00.000Z");

  const doc = buildSeedProductDocument({
    validatedSeed,
    category,
    store,
    uploadedImage,
    now,
  });

  assert.equal(doc.name, validatedSeed.name);
  assert.equal(doc.categoryId, category._id);
  assert.equal(doc.categoryName, category.name);
  assert.equal(doc.storeId, store._id);
  assert.equal(doc.storeName, store.name);
  assert.equal(doc.imageUrl, uploadedImage.secure_url);
  assert.equal(doc.imagePublicId, uploadedImage.public_id);
  assert.equal(doc.availability, true);
  assert.equal(doc.createdAt, now);
  assert.equal(doc.updatedAt, now);
});

test("seed-products.js has no hardcoded store IDs or placeholder image URLs", async () => {
  const source = await fs.readFile(
    path.resolve(__dirname, "../src/scripts/seed-products.js"),
    "utf8"
  );

  assert.equal(source.includes("placehold.co"), false);
  assert.equal(source.includes("seed-placeholder"), false);
  assert.equal(source.includes("6b2575760497af519b253f28"), false);
  assert.match(source, /process\.env\.STORE_ID/);
});
