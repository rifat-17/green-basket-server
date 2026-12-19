import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://carts-get-test.local";
const AUDIENCE = "http://carts-get-test.local";
const TEST_PREFIX = "carts-get-test-";

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;

const users = {};
const tokens = {};
const products = {};
const createdProductIds = [];
const createdUserIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "carts-get-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

function makeProduct(key, overrides = {}) {
  const now = new Date();
  return {
    name: `Cart Get Product ${key}`,
    description: `Cart get test product ${key}`,
    categoryId: new ObjectId(),
    categoryName: "Cart Get Test Category",
    storeId: new ObjectId(),
    storeName: `Cart Get Store ${key}`,
    imageUrl: `https://placehold.co/600x400?text=${key}`,
    imagePublicId: `test-placeholder/cart-get-${key}`,
    price: 100,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity: 10,
    availability: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function getCart(token, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${apiBaseUrl}/api/v1/carts${query}`, {
    headers,
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function seedCart(userId, items) {
  const now = new Date();
  await db.collection("carts").deleteMany({ userId });
  await db.collection("carts").insertOne({
    userId,
    items,
    createdAt: now,
    updatedAt: now,
  });
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "carts-get-test-key",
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

  await connectToMongoDB();

  const now = new Date();
  for (const [key, role] of [
    ["CUSTOMER_A", "CUSTOMER"],
    ["CUSTOMER_B", "CUSTOMER"],
    ["CUSTOMER_EMPTY", "CUSTOMER"],
    ["CUSTOMER_NO_CART", "CUSTOMER"],
    ["MANAGER", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Cart Get Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[key] = { ...doc, _id: result.insertedId };
    createdUserIds.push(result.insertedId);
    tokens[key] = await signToken(String(result.insertedId));
  }

  const productDocs = {
    DISCOUNTED: makeProduct("discounted", {
      price: 120,
      discountedPrice: 99.5,
      unit: "2 kg",
    }),
    REGULAR: makeProduct("regular", {
      price: 50,
      discountedPrice: null,
      stockQuantity: 5,
    }),
    INVALID_HIGH_DISCOUNT: makeProduct("invalid-high", {
      price: 30,
      discountedPrice: 200,
    }),
    INVALID_ZERO_DISCOUNT: makeProduct("invalid-zero", {
      price: 20,
      discountedPrice: 0,
    }),
    UNAVAILABLE: makeProduct("unavailable", {
      price: 15,
      availability: false,
    }),
    LOW_STOCK: makeProduct("low-stock", {
      price: 40,
      discountedPrice: 35,
      stockQuantity: 2,
    }),
    TO_DELETE: makeProduct("to-delete", {
      price: 25,
    }),
  };

  for (const [key, doc] of Object.entries(productDocs)) {
    const result = await db.collection("products").insertOne(doc);
    products[key] = { ...doc, _id: result.insertedId };
    createdProductIds.push(result.insertedId);
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdUserIds.length > 0) {
    await db.collection("carts").deleteMany({ userId: { $in: createdUserIds } });
    const stringIds = createdUserIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: createdUserIds } });
    await db.collection("session").deleteMany({ userId: { $in: [...createdUserIds, ...stringIds] } });
    await db.collection("account").deleteMany({ userId: { $in: [...createdUserIds, ...stringIds] } });
  }

  if (createdProductIds.length > 0) {
    await db.collection("products").deleteMany({ _id: { $in: createdProductIds } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("returns an empty cart with zero totals when the customer has no cart", async () => {
  const { status, payload } = await getCart(tokens.CUSTOMER_NO_CART);

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.deepEqual(payload.data, {
    items: [],
    totalQuantity: 0,
    totalPrice: 0,
    createdAt: null,
    updatedAt: null,
  });
});

test("returns an empty cart when the stored cart has no items", async () => {
  await seedCart(users.CUSTOMER_EMPTY._id, []);

  const { status, payload } = await getCart(tokens.CUSTOMER_EMPTY);
  assert.equal(status, 200);
  assert.deepEqual(payload.data.items, []);
  assert.equal(payload.data.totalQuantity, 0);
  assert.equal(payload.data.totalPrice, 0);
  assert.ok(payload.data.createdAt);
});

test("joins product data, uses valid discounts and calculates subtotals and totals", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.DISCOUNTED._id, quantity: 2 },
    { productId: products.REGULAR._id, quantity: 3 },
    { productId: products.INVALID_HIGH_DISCOUNT._id, quantity: 1 },
    { productId: products.INVALID_ZERO_DISCOUNT._id, quantity: 2 },
  ]);

  const { status, payload } = await getCart(tokens.CUSTOMER_A);
  assert.equal(status, 200);
  assert.equal(payload.success, true);

  const { items, totalQuantity, totalPrice } = payload.data;
  assert.equal(items.length, 4);
  assert.equal(totalQuantity, 8);
  assert.equal(totalPrice, 419);

  const discounted = items[0];
  assert.equal(discounted.productId, String(products.DISCOUNTED._id));
  assert.equal(discounted.name, products.DISCOUNTED.name);
  assert.equal(discounted.imageUrl, products.DISCOUNTED.imageUrl);
  assert.equal(discounted.storeName, products.DISCOUNTED.storeName);
  assert.equal(discounted.price, 120);
  assert.equal(discounted.discountedPrice, 99.5);
  assert.equal(discounted.unit, "2 kg");
  assert.equal(discounted.quantity, 2);
  assert.equal(discounted.stockQuantity, 10);
  assert.equal(discounted.availability, true);
  assert.equal(discounted.subtotal, 199);
  assert.equal(discounted.isAvailable, true);
  assert.equal(discounted.unavailableReason, null);

  const regular = items[1];
  assert.equal(regular.discountedPrice, null);
  assert.equal(regular.subtotal, 150);

  const invalidHigh = items[2];
  assert.equal(invalidHigh.price, 30);
  assert.equal(invalidHigh.discountedPrice, null);
  assert.equal(invalidHigh.subtotal, 30);

  const invalidZero = items[3];
  assert.equal(invalidZero.price, 20);
  assert.equal(invalidZero.discountedPrice, null);
  assert.equal(invalidZero.subtotal, 40);
});

test("uses current product prices and discounts instead of stale cart values", async () => {
  await db.collection("products").updateOne(
    { _id: products.REGULAR._id },
    { $set: { price: 60, discountedPrice: 45 } }
  );

  try {
    const { status, payload } = await getCart(tokens.CUSTOMER_A);
    assert.equal(status, 200);

    const regular = payload.data.items.find(
      (item) => item.productId === String(products.REGULAR._id)
    );
    assert.equal(regular.price, 60);
    assert.equal(regular.discountedPrice, 45);
    assert.equal(regular.quantity, 3);
    assert.equal(regular.subtotal, 135);
    assert.equal(payload.data.totalPrice, 404);
  } finally {
    await db.collection("products").updateOne(
      { _id: products.REGULAR._id },
      { $set: { price: 50, discountedPrice: null } }
    );
  }
});

test("flags unavailable, insufficient stock and deleted products without losing cart items", async () => {
  await db.collection("products").deleteOne({ _id: products.TO_DELETE._id });

  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.DISCOUNTED._id, quantity: 1 },
    { productId: products.UNAVAILABLE._id, quantity: 2 },
    { productId: products.LOW_STOCK._id, quantity: 3 },
    { productId: products.TO_DELETE._id, quantity: 2 },
  ]);

  const { status, payload } = await getCart(tokens.CUSTOMER_B);
  assert.equal(status, 200);
  assert.equal(payload.data.items.length, 4);
  assert.equal(payload.data.totalQuantity, 8);

  const available = payload.data.items[0];
  assert.equal(available.isAvailable, true);
  assert.equal(available.subtotal, 99.5);

  const unavailable = payload.data.items[1];
  assert.equal(unavailable.productId, String(products.UNAVAILABLE._id));
  assert.equal(unavailable.availability, false);
  assert.equal(unavailable.isAvailable, false);
  assert.match(unavailable.unavailableReason, /no longer available/i);
  assert.equal(unavailable.subtotal, 30);

  const lowStock = payload.data.items[2];
  assert.equal(lowStock.availability, true);
  assert.equal(lowStock.stockQuantity, 2);
  assert.equal(lowStock.isAvailable, false);
  assert.match(lowStock.unavailableReason, /stock/i);
  assert.equal(lowStock.subtotal, 105);

  const deleted = payload.data.items[3];
  assert.equal(deleted.productId, String(products.TO_DELETE._id));
  assert.equal(deleted.quantity, 2);
  assert.equal(deleted.name, null);
  assert.equal(deleted.imageUrl, null);
  assert.equal(deleted.storeName, null);
  assert.equal(deleted.price, null);
  assert.equal(deleted.discountedPrice, null);
  assert.equal(deleted.unit, null);
  assert.equal(deleted.stockQuantity, 0);
  assert.equal(deleted.availability, false);
  assert.equal(deleted.subtotal, 0);
  assert.equal(deleted.isAvailable, false);
  assert.match(deleted.unavailableReason, /no longer exists/i);

  assert.equal(payload.data.totalPrice, 234.5);
});

test("returns only the authenticated customer's cart and ignores userId query params", async () => {
  const otherUserId = new ObjectId();
  await db.collection("carts").insertOne({
    userId: otherUserId,
    items: [{ productId: products.DISCOUNTED._id, quantity: 9 }],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  try {
    const { status, payload } = await getCart(
      tokens.CUSTOMER_A,
      `?userId=${otherUserId}`
    );
    assert.equal(status, 200);

    const itemIds = payload.data.items.map((item) => item.productId);
    assert.deepEqual(itemIds, [
      String(products.DISCOUNTED._id),
      String(products.REGULAR._id),
      String(products.INVALID_HIGH_DISCOUNT._id),
      String(products.INVALID_ZERO_DISCOUNT._id),
    ]);
    assert.equal(payload.data.items[0].quantity, 2);
  } finally {
    await db.collection("carts").deleteOne({ userId: otherUserId });
  }
});

test("requires authentication and the CUSTOMER role", async () => {
  assert.equal((await getCart()).status, 401);
  assert.equal((await getCart("not-a-jwt")).status, 401);
  assert.equal((await getCart(tokens.MANAGER)).status, 403);
  assert.equal((await getCart(tokens.ADMIN)).status, 403);
});
