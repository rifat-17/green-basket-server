import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://carts-add-item-test.local";
const AUDIENCE = "http://carts-add-item-test.local";
const TEST_PREFIX = "carts-add-item-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "carts-add-item-test-key" })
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
    name: `Cart Test Product ${key}`,
    description: `Cart test product ${key}`,
    categoryId: new ObjectId(),
    categoryName: "Cart Test Category",
    storeId: new ObjectId(),
    storeName: "Cart Test Store",
    imageUrl: "https://placehold.co/600x400?text=cart-test",
    imagePublicId: `test-placeholder/cart-${key}`,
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

async function addCartItem(body, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${apiBaseUrl}/api/v1/carts/items`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function getCartsForUser(userId) {
  return db.collection("carts").find({ userId }).toArray();
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "carts-add-item-test-key",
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
    ["CUSTOMER_C", "CUSTOMER"],
    ["CUSTOMER_D", "CUSTOMER"],
    ["CUSTOMER_E", "CUSTOMER"],
    ["MANAGER", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Cart Test ${key}`,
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
    AVAILABLE: makeProduct("available", { stockQuantity: 10 }),
    LOW_STOCK: makeProduct("low-stock", { stockQuantity: 3 }),
    ZERO_STOCK: makeProduct("zero-stock", { stockQuantity: 0 }),
    UNAVAILABLE: makeProduct("unavailable", { availability: false }),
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

test("creates a cart automatically and adds a new item with default quantity 1", async () => {
  const { status, payload } = await addCartItem(
    { productId: String(products.AVAILABLE._id) },
    tokens.CUSTOMER_A
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(String(payload.data.userId), String(users.CUSTOMER_A._id));
  assert.equal(payload.data.items.length, 1);
  assert.equal(String(payload.data.items[0].productId), String(products.AVAILABLE._id));
  assert.equal(payload.data.items[0].quantity, 1);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);

  const carts = await getCartsForUser(users.CUSTOMER_A._id);
  assert.equal(carts.length, 1);
  assert.equal(carts[0].items[0].quantity, 1);
});

test("increments quantity when the product already exists in the customer's cart", async () => {
  const first = await addCartItem(
    { productId: String(products.AVAILABLE._id), quantity: 2 },
    tokens.CUSTOMER_A
  );
  assert.equal(first.status, 200);
  assert.equal(first.payload.data.items[0].quantity, 3);

  const second = await addCartItem(
    { productId: String(products.AVAILABLE._id), quantity: 4 },
    tokens.CUSTOMER_A
  );
  assert.equal(second.status, 200);
  assert.equal(second.payload.data.items.length, 1);
  assert.equal(second.payload.data.items[0].quantity, 7);

  const carts = await getCartsForUser(users.CUSTOMER_A._id);
  assert.equal(carts.length, 1);
  assert.equal(carts[0].items[0].quantity, 7);
});

test("ignores a userId supplied in the request body", async () => {
  const { status, payload } = await addCartItem(
    {
      productId: String(products.AVAILABLE._id),
      quantity: 1,
      userId: String(users.CUSTOMER_B._id),
    },
    tokens.CUSTOMER_B
  );

  assert.equal(status, 200);
  assert.equal(String(payload.data.userId), String(users.CUSTOMER_B._id));

  const spoofedTarget = await getCartsForUser(users.CUSTOMER_B._id);
  assert.equal(spoofedTarget.length, 1);
  const spoofedSource = await getCartsForUser(users.CUSTOMER_A._id);
  assert.equal(spoofedSource.length, 1);
  assert.equal(spoofedSource[0].items[0].quantity, 7);
});

test("validates productId and quantity input", async () => {
  for (const body of [
    undefined,
    {},
    { productId: "not-an-object-id" },
    { productId: 123 },
    { productId: String(products.AVAILABLE._id), quantity: 0 },
    { productId: String(products.AVAILABLE._id), quantity: -1 },
    { productId: String(products.AVAILABLE._id), quantity: 1.5 },
    { productId: String(products.AVAILABLE._id), quantity: "abc" },
  ]) {
    const { status, payload } = await addCartItem(body, tokens.CUSTOMER_C);
    assert.equal(status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(payload.success, false);
  }

  const carts = await getCartsForUser(users.CUSTOMER_C._id);
  assert.equal(carts.length, 0);
});

test("rejects unknown, unavailable and out-of-stock products", async () => {
  const unknown = await addCartItem(
    { productId: new ObjectId().toHexString() },
    tokens.CUSTOMER_C
  );
  assert.equal(unknown.status, 404);

  const unavailable = await addCartItem(
    { productId: String(products.UNAVAILABLE._id) },
    tokens.CUSTOMER_C
  );
  assert.equal(unavailable.status, 400);

  const outOfStock = await addCartItem(
    { productId: String(products.ZERO_STOCK._id) },
    tokens.CUSTOMER_C
  );
  assert.equal(outOfStock.status, 400);

  const carts = await getCartsForUser(users.CUSTOMER_C._id);
  assert.equal(carts.length, 0);
});

test("prevents the resulting quantity from exceeding current stock", async () => {
  const tooMany = await addCartItem(
    { productId: String(products.LOW_STOCK._id), quantity: 4 },
    tokens.CUSTOMER_D
  );
  assert.equal(tooMany.status, 400);

  const first = await addCartItem(
    { productId: String(products.LOW_STOCK._id), quantity: 2 },
    tokens.CUSTOMER_D
  );
  assert.equal(first.status, 200);
  assert.equal(first.payload.data.items[0].quantity, 2);

  const overflow = await addCartItem(
    { productId: String(products.LOW_STOCK._id), quantity: 2 },
    tokens.CUSTOMER_D
  );
  assert.equal(overflow.status, 400);

  const carts = await getCartsForUser(users.CUSTOMER_D._id);
  assert.equal(carts[0].items[0].quantity, 2);
});

test("keeps carts isolated between customers", async () => {
  const customerA = await getCartsForUser(users.CUSTOMER_A._id);
  const customerB = await getCartsForUser(users.CUSTOMER_B._id);

  assert.equal(customerA.length, 1);
  assert.equal(customerB.length, 1);
  assert.notEqual(String(customerA[0]._id), String(customerB[0]._id));
  assert.equal(customerA[0].items.length, 1);
  assert.equal(customerA[0].items[0].quantity, 7);
  assert.equal(customerB[0].items[0].quantity, 1);
});

test("requires authentication and the CUSTOMER role", async () => {
  const body = { productId: String(products.AVAILABLE._id) };

  const anonymous = await addCartItem(body);
  assert.equal(anonymous.status, 401);

  const malformed = await addCartItem(body, "not-a-jwt");
  assert.equal(malformed.status, 401);

  const manager = await addCartItem(body, tokens.MANAGER);
  assert.equal(manager.status, 403);

  const admin = await addCartItem(body, tokens.ADMIN);
  assert.equal(admin.status, 403);

  assert.equal((await getCartsForUser(users.MANAGER._id)).length, 0);
  assert.equal((await getCartsForUser(users.ADMIN._id)).length, 0);
});

test("concurrent requests never exceed stock", async () => {
  const attempts = 10;
  const results = await Promise.all(
    Array.from({ length: attempts }, () =>
      addCartItem({ productId: String(products.LOW_STOCK._id), quantity: 1 }, tokens.CUSTOMER_E)
    )
  );

  const successes = results.filter((result) => result.status === 200);
  assert.equal(successes.length, products.LOW_STOCK.stockQuantity);

  const carts = await getCartsForUser(users.CUSTOMER_E._id);
  assert.equal(carts.length, 1);
  assert.equal(carts[0].items[0].quantity, products.LOW_STOCK.stockQuantity);
});

test("concurrent first-time adds of different products create a single cart with both items", async () => {
  const [first, second] = await Promise.all([
    addCartItem({ productId: String(products.AVAILABLE._id) }, tokens.CUSTOMER_B),
    addCartItem({ productId: String(products.LOW_STOCK._id) }, tokens.CUSTOMER_B),
  ]);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);

  const carts = await getCartsForUser(users.CUSTOMER_B._id);
  assert.equal(carts.length, 1);
  assert.equal(carts[0].items.length, 2);
});
