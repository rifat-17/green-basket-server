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
  resolveSeedBatch,
  SEED_PRODUCTS,
  validateSeedProduct,
} from "../src/scripts/seed-products.js";
import { SEED_PRODUCTS_BATCH_2 } from "../src/scripts/seed-products-batch-2.js";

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
  assert.equal(SEED_PRODUCTS.length, 15);
  assert.equal(SEED_PRODUCTS[0].name, "Fazli Mango");
  assert.equal(SEED_PRODUCTS[14].name, "Miniket Rice");

  for (const seed of SEED_PRODUCTS) {
    const validated = validateSeedProduct(seed);
    assert.equal(validated.name, seed.name);
    assert.ok(validated.imageFile.endsWith(".jpg"));
  }
});

test("resolveSeedBatch defaults to batch 1, selects batch 2, and rejects invalid batches", () => {
  assert.deepEqual(resolveSeedBatch(undefined), { batch: "1", products: SEED_PRODUCTS });
  assert.deepEqual(resolveSeedBatch(""), { batch: "1", products: SEED_PRODUCTS });
  assert.deepEqual(resolveSeedBatch("1"), { batch: "1", products: SEED_PRODUCTS });
  assert.deepEqual(resolveSeedBatch("2"), { batch: "2", products: SEED_PRODUCTS_BATCH_2 });
  assert.throws(() => resolveSeedBatch("3"), /Invalid SEED_BATCH/i);
});

test("SEED_PRODUCTS_BATCH_2 has 15 valid products with no name or filename overlap with batch 1", () => {
  assert.equal(SEED_PRODUCTS_BATCH_2.length, 15);

  const batch1Names = new Set(SEED_PRODUCTS.map((p) => normalizeProductName(p.name)));
  const batch1Files = new Set(SEED_PRODUCTS.map((p) => p.imageFile));
  const batch2Names = new Set();
  const batch2Files = new Set();

  for (const seed of SEED_PRODUCTS_BATCH_2) {
    const validated = validateSeedProduct(seed);
    const normalized = normalizeProductName(validated.name);

    assert.equal(batch1Names.has(normalized), false);
    assert.equal(batch1Files.has(validated.imageFile), false);
    assert.equal(batch2Names.has(normalized), false);
    assert.equal(batch2Files.has(validated.imageFile), false);
    assert.ok(validated.imageFile.endsWith(".jpg"));

    batch2Names.add(normalized);
    batch2Files.add(validated.imageFile);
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
