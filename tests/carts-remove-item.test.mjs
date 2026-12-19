import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://carts-remove-item-test.local";
const AUDIENCE = "http://carts-remove-item-test.local";
const TEST_PREFIX = "carts-remove-item-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "carts-remove-item-test-key" })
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
    name: `Cart Remove Product ${key}`,
    description: `Cart remove test product ${key}`,
    categoryId: new ObjectId(),
    categoryName: "Cart Remove Test Category",
    storeId: new ObjectId(),
    storeName: `Cart Remove Store ${key}`,
    imageUrl: `https://placehold.co/600x400?text=remove-${key}`,
    imagePublicId: `test-placeholder/cart-remove-${key}`,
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

async function removeCartItem(productId, token, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(
    `${apiBaseUrl}/api/v1/carts/items/${productId}${query}`,
    {
      method: "DELETE",
      headers,
    }
  );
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

async function getStoredCart(userId) {
  return db.collection("carts").findOne({ userId });
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "carts-remove-item-test-key",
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
    ["CUSTOMER_NO_CART", "CUSTOMER"],
    ["MANAGER", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Cart Remove Test ${key}`,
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
    APPLES: makeProduct("apples", {
      name: "Fresh Apples",
      price: 100,
      discountedPrice: 80,
      unit: "1 kg",
      storeName: "Green Orchard",
      stockQuantity: 10,
    }),
    MILK: makeProduct("milk", {
      name: "Farm Milk",
      price: 50,
      discountedPrice: null,
      unit: "1 L",
      storeName: "Dairy Farm",
      stockQuantity: 5,
    }),
    BREAD: makeProduct("bread", {
      name: "Sourdough Bread",
      price: 30,
      discountedPrice: 25,
      unit: "500 g",
      storeName: "Daily Bakery",
      stockQuantity: 8,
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

test("removes only the matching item, preserves other items and returns recalculated cart", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 2 },
    { productId: products.MILK._id, quantity: 3 },
    { productId: products.BREAD._id, quantity: 1 },
  ]);

  const { status, payload } = await removeCartItem(
    String(products.APPLES._id),
    tokens.CUSTOMER_A
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.match(payload.message, /removed/i);

  const { items, totalQuantity, totalPrice } = payload.data;
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((item) => item.productId),
    [String(products.MILK._id), String(products.BREAD._id)]
  );
  assert.equal(totalQuantity, 4);
  assert.equal(totalPrice, 175);

  const milk = items[0];
  assert.equal(milk.name, "Farm Milk");
  assert.equal(milk.imageUrl, products.MILK.imageUrl);
  assert.equal(milk.storeName, "Dairy Farm");
  assert.equal(milk.price, 50);
  assert.equal(milk.discountedPrice, null);
  assert.equal(milk.unit, "1 L");
  assert.equal(milk.quantity, 3);
  assert.equal(milk.stockQuantity, 5);
  assert.equal(milk.availability, true);
  assert.equal(milk.subtotal, 150);
  assert.equal(milk.isAvailable, true);

  const bread = items[1];
  assert.equal(bread.name, "Sourdough Bread");
  assert.equal(bread.price, 30);
  assert.equal(bread.discountedPrice, 25);
  assert.equal(bread.quantity, 1);
  assert.equal(bread.subtotal, 25);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);

  const stored = await getStoredCart(users.CUSTOMER_A._id);
  assert.deepEqual(
    stored.items.map((item) => String(item.productId)),
    [String(products.MILK._id), String(products.BREAD._id)]
  );
  assert.equal(stored.items[0].quantity, 3);
  assert.equal(stored.items[1].quantity, 1);
});

test("returns an empty cart with zero totals after removing the last item", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.BREAD._id, quantity: 2 },
  ]);

  const { status, payload } = await removeCartItem(
    String(products.BREAD._id),
    tokens.CUSTOMER_A
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.deepEqual(payload.data.items, []);
  assert.equal(payload.data.totalQuantity, 0);
  assert.equal(payload.data.totalPrice, 0);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);

  const stored = await getStoredCart(users.CUSTOMER_A._id);
  assert.ok(stored);
  assert.deepEqual(stored.items, []);
});

test("rejects invalid product IDs without changing the cart", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 2 },
  ]);

  for (const invalidId of ["not-an-object-id", "123", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
    const { status, payload } = await removeCartItem(
      invalidId,
      tokens.CUSTOMER_A
    );
    assert.equal(status, 400, `expected 400 for ${invalidId}`);
    assert.equal(payload.success, false);
  }

  const stored = await getStoredCart(users.CUSTOMER_A._id);
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].quantity, 2);
});

test("returns 404 when the cart does not exist or the product is not in the cart", async () => {
  const noCart = await removeCartItem(
    String(products.APPLES._id),
    tokens.CUSTOMER_NO_CART
  );
  assert.equal(noCart.status, 404);
  assert.equal(noCart.payload.success, false);

  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.MILK._id, quantity: 2 },
  ]);

  const missingItem = await removeCartItem(
    String(products.APPLES._id),
    tokens.CUSTOMER_B
  );
  assert.equal(missingItem.status, 404);
  assert.equal(missingItem.payload.success, false);

  const stored = await getStoredCart(users.CUSTOMER_B._id);
  assert.equal(stored.items.length, 1);
  assert.equal(String(stored.items[0].productId), String(products.MILK._id));
  assert.equal(stored.items[0].quantity, 2);
});

test("enforces customer isolation and ignores spoofed userId input", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 2 },
    { productId: products.BREAD._id, quantity: 1 },
  ]);
  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.APPLES._id, quantity: 4 },
    { productId: products.MILK._id, quantity: 2 },
  ]);

  const removed = await removeCartItem(
    String(products.APPLES._id),
    tokens.CUSTOMER_A,
    `?userId=${users.CUSTOMER_B._id}`
  );
  assert.equal(removed.status, 200);
  assert.deepEqual(
    removed.payload.data.items.map((item) => item.productId),
    [String(products.BREAD._id)]
  );
  assert.equal(removed.payload.data.totalQuantity, 1);
  assert.equal(removed.payload.data.totalPrice, 25);

  const cartB = await getStoredCart(users.CUSTOMER_B._id);
  assert.equal(cartB.items.length, 2);
  assert.equal(
    cartB.items.find((item) => item.productId.equals(products.APPLES._id)).quantity,
    4
  );
  assert.equal(
    cartB.items.find((item) => item.productId.equals(products.MILK._id)).quantity,
    2
  );

  const otherCustomerItem = await removeCartItem(
    String(products.MILK._id),
    tokens.CUSTOMER_A
  );
  assert.equal(otherCustomerItem.status, 404);

  const cartBAfter = await getStoredCart(users.CUSTOMER_B._id);
  assert.equal(
    cartBAfter.items.find((item) => item.productId.equals(products.MILK._id)).quantity,
    2
  );
});

test("requires authentication and the CUSTOMER role", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 1 },
  ]);
  const productId = String(products.APPLES._id);

  assert.equal((await removeCartItem(productId)).status, 401);
  assert.equal((await removeCartItem(productId, "not-a-jwt")).status, 401);
  assert.equal((await removeCartItem(productId, tokens.MANAGER)).status, 403);
  assert.equal((await removeCartItem(productId, tokens.ADMIN)).status, 403);

  const stored = await getStoredCart(users.CUSTOMER_A._id);
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].quantity, 1);
});
