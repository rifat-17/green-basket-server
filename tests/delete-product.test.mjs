import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { v2 as cloudinary } from "cloudinary";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://delete-product-test.local";
const AUDIENCE = "http://delete-product-test.local";
const TEST_PREFIX = "delete-product-test-";

const CLOUDINARY_KEYS = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
];

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};
const originalCloudinaryEnv = Object.fromEntries(
  CLOUDINARY_KEYS.map((key) => [key, process.env[key]])
);

const originalDestroy = cloudinary.uploader.destroy;

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;

const users = {};
const tokens = {};
const stores = {};
const createdStoreIds = [];
const createdCategoryIds = [];
const seededProductIds = [];

let destroyBehavior = "success";
let destroyed = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "delete-product-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function deleteProductRequest(token, productId) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(
    `${apiBaseUrl}/api/v1/products/${productId}`,
    { method: "DELETE", headers }
  );
  const payload = await response.json().catch(() => null);

  return { status: response.status, payload };
}

async function insertProduct(overrides = {}) {
  const now = new Date();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const doc = {
    name: `Delete Test Product ${suffix}`,
    description: "Product for delete tests",
    categoryId: new ObjectId(),
    categoryName: "Delete Test Category",
    storeId: stores.ACTIVE._id,
    storeName: stores.ACTIVE.name,
    imageUrl: `https://res.cloudinary.com/test-cloud/image/upload/greenbasket/products/delete-test-${suffix}.png`,
    imagePublicId: `greenbasket/products/delete-test-${suffix}`,
    price: 120,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity: 5,
    availability: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  const result = await db.collection("products").insertOne(doc);
  seededProductIds.push(result.insertedId);
  return { ...doc, _id: result.insertedId };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "delete-product-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}/jwks`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
  process.env.CLOUDINARY_API_KEY = "test-key";
  process.env.CLOUDINARY_API_SECRET = "test-secret";

  cloudinary.uploader.destroy = async (publicId, options) => {
    if (destroyBehavior === "fail") {
      throw new Error("Simulated Cloudinary cleanup failure");
    }

    destroyed.push({ publicId, options });
    return { result: "ok" };
  };

  await connectToMongoDB();

  const now = new Date();
  for (const [key, role] of [
    ["MANAGER_A", "STORE_MANAGER"],
    ["MANAGER_B", "STORE_MANAGER"],
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `Delete Product Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}-${Math.random()
        .toString(16)
        .slice(2)}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[key] = { ...doc, _id: result.insertedId };
    tokens[key] = await signToken(String(result.insertedId));
  }

  for (const [key, name, managerId, isActive] of [
    ["ACTIVE", "Delete Test Active Store", users.MANAGER_A._id, true],
    ["OTHER", "Delete Test Other Store", users.MANAGER_B._id, true],
    ["INACTIVE", "Delete Test Inactive Store", users.MANAGER_INACTIVE_STORE._id, false],
  ]) {
    const doc = { name, managerId, isActive, createdAt: now, updatedAt: now };
    const result = await db.collection("stores").insertOne(doc);
    stores[key] = { ...doc, _id: result.insertedId };
    createdStoreIds.push(result.insertedId);
  }

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const categoryDoc = {
    name: `Delete Test Category ${suffix}`,
    slug: `delete-test-category-${suffix}`,
    image: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const categoryResult = await db.collection("categories").insertOne(categoryDoc);
  createdCategoryIds.push(categoryResult.insertedId);

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (seededProductIds.length > 0) {
    await db.collection("products").deleteMany({
      _id: { $in: seededProductIds },
    });
  }

  if (createdStoreIds.length > 0) {
    await db.collection("products").deleteMany({
      storeId: { $in: createdStoreIds },
    });
    await db.collection("stores").deleteMany({
      _id: { $in: createdStoreIds },
    });
  }

  if (createdCategoryIds.length > 0) {
    await db.collection("categories").deleteMany({
      _id: { $in: createdCategoryIds },
    });
  }

  const userIds = Object.values(users).map((u) => u._id);
  if (userIds.length > 0) {
    const stringIds = userIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
    await db.collection("session").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
    await db.collection("account").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
  }

  cloudinary.uploader.destroy = originalDestroy;

  for (const key of CLOUDINARY_KEYS) {
    if (originalCloudinaryEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalCloudinaryEnv[key];
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("STORE_MANAGER deletes own product from MongoDB and Cloudinary", async () => {
  destroyBehavior = "success";
  destroyed = [];
  const product = await insertProduct();

  const { status, payload } = await deleteProductRequest(
    tokens.MANAGER_A,
    String(product._id)
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.match(payload.message, /deleted successfully/i);
  assert.equal(String(payload.data._id), String(product._id));
  assert.equal(payload.data.name, product.name);

  const stored = await db.collection("products").findOne({ _id: product._id });
  assert.equal(stored, null);

  assert.deepEqual(
    destroyed.map((entry) => entry.publicId),
    [product.imagePublicId]
  );

  const second = await deleteProductRequest(
    tokens.MANAGER_A,
    String(product._id)
  );
  assert.equal(second.status, 404);
  assert.equal(destroyed.length, 1);
});

test("enforces store ownership and requires an active store", async () => {
  destroyBehavior = "success";
  destroyed = [];
  const ownProduct = await insertProduct();
  const otherProduct = await insertProduct({
    storeId: stores.OTHER._id,
    storeName: stores.OTHER.name,
  });

  const otherAttempt = await deleteProductRequest(
    tokens.MANAGER_B,
    String(ownProduct._id)
  );
  assert.equal(otherAttempt.status, 403);
  assert.equal(otherAttempt.payload.success, false);
  assert.match(otherAttempt.payload.message, /belong/i);

  const ownStillThere = await db
    .collection("products")
    .findOne({ _id: ownProduct._id });
  assert.ok(ownStillThere);

  const crossAttempt = await deleteProductRequest(
    tokens.MANAGER_A,
    String(otherProduct._id)
  );
  assert.equal(crossAttempt.status, 403);
  assert.equal(crossAttempt.payload.success, false);

  const otherStillThere = await db
    .collection("products")
    .findOne({ _id: otherProduct._id });
  assert.ok(otherStillThere);
  assert.equal(destroyed.length, 0);

  for (const token of [tokens.MANAGER_NO_STORE, tokens.MANAGER_INACTIVE_STORE]) {
    const res = await deleteProductRequest(token, String(ownProduct._id));
    assert.equal(res.status, 409);
    assert.equal(res.payload.success, false);
    assert.match(res.payload.message, /active store/i);
  }

  const stillThere = await db.collection("products").findOne({ _id: ownProduct._id });
  assert.ok(stillThere);
  assert.equal(destroyed.length, 0);
});

test("validates product id and returns 404 for missing products", async () => {
  destroyBehavior = "success";
  destroyed = [];

  for (const invalidId of ["not-an-id", "123", "zzzzzzzzzzzz"]) {
    const res = await deleteProductRequest(tokens.MANAGER_A, invalidId);
    assert.equal(res.status, 400, `Expected 400 for ${invalidId}`);
    assert.equal(res.payload.success, false);
  }

  const missing = await deleteProductRequest(
    tokens.MANAGER_A,
    new ObjectId().toHexString()
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.payload.success, false);
  assert.match(missing.payload.message, /not found/i);
  assert.equal(destroyed.length, 0);
});

test("requires authentication and STORE_MANAGER role", async () => {
  destroyBehavior = "success";
  destroyed = [];
  const product = await insertProduct();

  const noToken = await deleteProductRequest(null, String(product._id));
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.success, false);

  for (const role of ["ADMIN", "CUSTOMER"]) {
    const res = await deleteProductRequest(tokens[role], String(product._id));
    assert.equal(res.status, 403, `Expected 403 for ${role}`);
    assert.equal(res.payload.success, false);
  }

  const stored = await db.collection("products").findOne({ _id: product._id });
  assert.ok(stored);
  assert.equal(destroyed.length, 0);
});

test("Cloudinary cleanup failure does not report database deletion as failed", async () => {
  destroyBehavior = "fail";
  destroyed = [];
  const product = await insertProduct();
  const originalConsoleError = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args);

  try {
    const { status, payload } = await deleteProductRequest(
      tokens.MANAGER_A,
      String(product._id)
    );

    assert.equal(status, 200);
    assert.equal(payload.success, true);
    assert.match(payload.message, /deleted successfully/i);
    assert.equal(String(payload.data._id), String(product._id));

    const stored = await db.collection("products").findOne({ _id: product._id });
    assert.equal(stored, null);

    assert.equal(destroyed.length, 0);
    assert.ok(loggedErrors.length > 0, "cleanup failure should be logged");
  } finally {
    destroyBehavior = "success";
    console.error = originalConsoleError;
  }
});
