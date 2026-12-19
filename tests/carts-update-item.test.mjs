import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://carts-update-item-test.local";
const AUDIENCE = "http://carts-update-item-test.local";
const TEST_PREFIX = "carts-update-item-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "carts-update-item-test-key" })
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
    name: `Cart Update Product ${key}`,
    description: `Cart update test product ${key}`,
    categoryId: new ObjectId(),
    categoryName: "Cart Update Test Category",
    storeId: new ObjectId(),
    storeName: `Cart Update Store ${key}`,
    imageUrl: `https://placehold.co/600x400?text=update-${key}`,
    imagePublicId: `test-placeholder/cart-update-${key}`,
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

async function updateCartItem(productId, body, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(
    `${apiBaseUrl}/api/v1/carts/items/${productId}`,
    {
      method: "PATCH",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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

async function getCartForUser(userId) {
  return db.collection("carts").findOne({ userId });
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "carts-update-item-test-key",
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
    ["CUSTOMER_CONCURRENT", "CUSTOMER"],
    ["MANAGER", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Cart Update Test ${key}`,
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
    UNAVAILABLE: makeProduct("unavailable", {
      price: 30,
      availability: false,
      stockQuantity: 10,
    }),
    ZERO_STOCK: makeProduct("zero-stock", {
      price: 25,
      stockQuantity: 0,
    }),
    DELETED: makeProduct("deleted", {
      price: 40,
      stockQuantity: 10,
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

test("sets absolute quantities for increases and decreases and returns recalculated cart", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 1 },
    { productId: products.MILK._id, quantity: 2 },
  ]);

  const increased = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 4 },
    tokens.CUSTOMER_A
  );

  assert.equal(increased.status, 200);
  assert.equal(increased.payload.success, true);
  assert.equal(increased.payload.data.items.length, 2);
  assert.equal(increased.payload.data.totalQuantity, 6);
  assert.equal(increased.payload.data.totalPrice, 420);

  const apples = increased.payload.data.items.find(
    (item) => item.productId === String(products.APPLES._id)
  );
  assert.equal(apples.quantity, 4);
  assert.equal(apples.name, "Fresh Apples");
  assert.equal(apples.imageUrl, products.APPLES.imageUrl);
  assert.equal(apples.storeName, "Green Orchard");
  assert.equal(apples.price, 100);
  assert.equal(apples.discountedPrice, 80);
  assert.equal(apples.unit, "1 kg");
  assert.equal(apples.stockQuantity, 10);
  assert.equal(apples.availability, true);
  assert.equal(apples.subtotal, 320);

  const milk = increased.payload.data.items.find(
    (item) => item.productId === String(products.MILK._id)
  );
  assert.equal(milk.quantity, 2);
  assert.equal(milk.subtotal, 100);

  const decreased = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 2 },
    tokens.CUSTOMER_A
  );

  assert.equal(decreased.status, 200);
  const decreasedApples = decreased.payload.data.items.find(
    (item) => item.productId === String(products.APPLES._id)
  );
  assert.equal(decreasedApples.quantity, 2);
  assert.equal(decreasedApples.subtotal, 160);
  assert.equal(decreased.payload.data.totalQuantity, 4);
  assert.equal(decreased.payload.data.totalPrice, 260);

  const stored = await getCartForUser(users.CUSTOMER_A._id);
  const storedApples = stored.items.find(
    (item) => String(item.productId) === String(products.APPLES._id)
  );
  const storedMilk = stored.items.find(
    (item) => String(item.productId) === String(products.MILK._id)
  );
  assert.equal(storedApples.quantity, 2);
  assert.equal(storedMilk.quantity, 2);
});

test("rejects invalid productId and quantity values without changing the cart", async () => {
  const invalidProductIds = ["not-an-object-id", "123"];
  for (const productId of invalidProductIds) {
    const { status } = await updateCartItem(
      productId,
      { quantity: 2 },
      tokens.CUSTOMER_A
    );
    assert.equal(status, 400);
  }

  const invalidBodies = [
    undefined,
    {},
    { quantity: null },
    { quantity: 0 },
    { quantity: -2 },
    { quantity: 1.5 },
    { quantity: "abc" },
    { quantity: "" },
  ];

  for (const body of invalidBodies) {
    const { status, payload } = await updateCartItem(
      String(products.APPLES._id),
      body,
      tokens.CUSTOMER_A
    );
    assert.equal(status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(payload.success, false);
  }

  const stored = await getCartForUser(users.CUSTOMER_A._id);
  assert.equal(stored.items[0].quantity, 2);
});

test("returns 404 when the customer has no cart or the product is not in the cart", async () => {
  const noCart = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 2 },
    tokens.CUSTOMER_NO_CART
  );
  assert.equal(noCart.status, 404);

  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.MILK._id, quantity: 1 },
  ]);

  const missingItem = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 3 },
    tokens.CUSTOMER_B
  );
  assert.equal(missingItem.status, 404);

  const stored = await getCartForUser(users.CUSTOMER_B._id);
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].quantity, 1);
});

test("rejects deleted, unavailable, out-of-stock and over-stock updates", async () => {
  await db.collection("products").deleteOne({ _id: products.DELETED._id });

  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.APPLES._id, quantity: 2 },
    { productId: products.UNAVAILABLE._id, quantity: 1 },
    { productId: products.ZERO_STOCK._id, quantity: 1 },
    { productId: products.DELETED._id, quantity: 1 },
  ]);

  const deleted = await updateCartItem(
    String(products.DELETED._id),
    { quantity: 2 },
    tokens.CUSTOMER_B
  );
  assert.equal(deleted.status, 404);

  const unavailable = await updateCartItem(
    String(products.UNAVAILABLE._id),
    { quantity: 2 },
    tokens.CUSTOMER_B
  );
  assert.equal(unavailable.status, 400);

  const outOfStock = await updateCartItem(
    String(products.ZERO_STOCK._id),
    { quantity: 2 },
    tokens.CUSTOMER_B
  );
  assert.equal(outOfStock.status, 400);

  const overStock = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 11 },
    tokens.CUSTOMER_B
  );
  assert.equal(overStock.status, 400);

  const stored = await getCartForUser(users.CUSTOMER_B._id);
  for (const item of stored.items) {
    assert.equal(item.quantity, 2 - (item.productId.equals(products.APPLES._id) ? 0 : 1));
  }
});

test("enforces customer isolation and ignores a spoofed userId in the body", async () => {
  await seedCart(users.CUSTOMER_A._id, [
    { productId: products.APPLES._id, quantity: 2 },
  ]);
  await seedCart(users.CUSTOMER_B._id, [
    { productId: products.APPLES._id, quantity: 5 },
    { productId: products.MILK._id, quantity: 1 },
  ]);

  const updateA = await updateCartItem(
    String(products.APPLES._id),
    { quantity: 3, userId: String(users.CUSTOMER_B._id) },
    tokens.CUSTOMER_A
  );
  assert.equal(updateA.status, 200);

  const cartA = await getCartForUser(users.CUSTOMER_A._id);
  const cartB = await getCartForUser(users.CUSTOMER_B._id);
  assert.equal(cartA.items[0].quantity, 3);
  assert.equal(
    cartB.items.find((item) => item.productId.equals(products.APPLES._id)).quantity,
    5
  );

  const otherCustomerItem = await updateCartItem(
    String(products.MILK._id),
    { quantity: 2 },
    tokens.CUSTOMER_A
  );
  assert.equal(otherCustomerItem.status, 404);

  const cartBAfter = await getCartForUser(users.CUSTOMER_B._id);
  assert.equal(
    cartBAfter.items.find((item) => item.productId.equals(products.MILK._id)).quantity,
    1
  );
});

test("concurrent updates stay within stock and keep the cart consistent", async () => {
  await seedCart(users.CUSTOMER_CONCURRENT._id, [
    { productId: products.APPLES._id, quantity: 1 },
    { productId: products.MILK._id, quantity: 1 },
  ]);

  const requestedQuantities = [4, 7, 12, 20, 5, 9, 1, 15];
  const results = await Promise.all(
    requestedQuantities.map((quantity) =>
      updateCartItem(
        String(products.APPLES._id),
        { quantity },
        tokens.CUSTOMER_CONCURRENT
      )
    )
  );

  const statuses = results.map((result) => result.status);
  for (const quantity of requestedQuantities) {
    const index = requestedQuantities.indexOf(quantity);
    if (quantity > products.APPLES.stockQuantity) {
      assert.equal(statuses[index], 400);
    } else {
      assert.equal(statuses[index], 200);
    }
  }

  const stored = await getCartForUser(users.CUSTOMER_CONCURRENT._id);
  assert.equal(stored.items.length, 2);

  const apples = stored.items.find((item) =>
    item.productId.equals(products.APPLES._id)
  );
  const milk = stored.items.find((item) =>
    item.productId.equals(products.MILK._id)
  );

  assert.ok(apples.quantity >= 1 && apples.quantity <= products.APPLES.stockQuantity);
  assert.ok(requestedQuantities.includes(apples.quantity));
  assert.equal(milk.quantity, 1);
});

test("requires authentication and the CUSTOMER role", async () => {
  const pathProductId = String(products.APPLES._id);

  assert.equal((await updateCartItem(pathProductId, { quantity: 2 })).status, 401);
  assert.equal((await updateCartItem(pathProductId, { quantity: 2 }, "not-a-jwt")).status, 401);
  assert.equal((await updateCartItem(pathProductId, { quantity: 2 }, tokens.MANAGER)).status, 403);
  assert.equal((await updateCartItem(pathProductId, { quantity: 2 }, tokens.ADMIN)).status, 403);
});
