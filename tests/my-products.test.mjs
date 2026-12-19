import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { MAX_PRODUCTS_LIMIT } from "../src/modules/products/products.constant.js";

const ISSUER = "http://my-products-test.local";
const AUDIENCE = "http://my-products-test.local";
const TEST_PREFIX = "my-products-test-";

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
const stores = {};
const createdStoreIds = [];
let category;

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "my-products-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

function makeProduct(store, index) {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));

  return {
    name: `${store.name} Product ${index}`,
    description: `Product ${index} for ${store.name}`,
    categoryId: category._id,
    categoryName: category.name,
    storeId: store._id,
    storeName: store.name,
    imageUrl: "https://placehold.co/600x400?text=test",
    imagePublicId: `test-placeholder/product-${index}`,
    price: 100 + index,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity: 10,
    availability: true,
    createdAt,
    updatedAt: createdAt,
  };
}

async function getMyProducts(token, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/products/my-products${query}`, {
    headers,
  });
  const payload = await response.json().catch(() => null);

  return { status: response.status, payload };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "my-products-test-key",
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
    ["MANAGER_A", "STORE_MANAGER"],
    ["MANAGER_B", "STORE_MANAGER"],
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `My Products Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[key] = { ...doc, _id: result.insertedId };
    tokens[key] = await signToken(String(result.insertedId));
  }

  const storeDocs = [
    ["STORE_A", "My Products Store A", users.MANAGER_A._id, true],
    ["STORE_B", "My Products Store B", users.MANAGER_B._id, true],
    ["STORE_INACTIVE", "My Products Inactive Store", users.MANAGER_INACTIVE_STORE._id, false],
  ];

  for (const [key, name, managerId, isActive] of storeDocs) {
    const doc = { name, managerId, isActive, createdAt: now, updatedAt: now };
    const result = await db.collection("stores").insertOne(doc);
    stores[key] = { ...doc, _id: result.insertedId };
    createdStoreIds.push(result.insertedId);
  }

  const categoryDoc = {
    name: `My Products Test Category ${Date.now()}`,
    slug: `my-products-test-category-${Date.now()}`,
    image: null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const categoryResult = await db.collection("categories").insertOne(categoryDoc);
  category = { ...categoryDoc, _id: categoryResult.insertedId };

  // Store A has 5 products (oldest -> newest), Store B has 3 products.
  await db.collection("products").insertMany([
    ...[1, 2, 3, 4, 5].map((index) => makeProduct(stores.STORE_A, index)),
    ...[1, 2, 3].map((index) => makeProduct(stores.STORE_B, index)),
  ]);

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdStoreIds.length > 0) {
    await db.collection("products").deleteMany({
      storeId: { $in: createdStoreIds },
    });
    await db.collection("stores").deleteMany({
      _id: { $in: createdStoreIds },
    });
  }

  if (category) {
    await db.collection("categories").deleteOne({ _id: category._id });
  }

  const userIds = Object.values(users).map((u) => u._id);
  if (userIds.length > 0) {
    const stringIds = userIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
    await db.collection("session").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
    await db.collection("account").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("returns only the authenticated manager's active store products and ignores storeId query", async () => {
  const { status, payload } = await getMyProducts(
    tokens.MANAGER_A,
    `?storeId=${stores.STORE_B._id}&limit=${MAX_PRODUCTS_LIMIT}`
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(payload.data.products.length, 5);

  for (const product of payload.data.products) {
    assert.equal(String(product.storeId), String(stores.STORE_A._id));
  }

  const names = payload.data.products.map((product) => product.name);
  assert.deepEqual(names, [
    `${stores.STORE_A.name} Product 5`,
    `${stores.STORE_A.name} Product 4`,
    `${stores.STORE_A.name} Product 3`,
    `${stores.STORE_A.name} Product 2`,
    `${stores.STORE_A.name} Product 1`,
  ]);

  assert.deepEqual(payload.data.pagination, {
    page: 1,
    limit: MAX_PRODUCTS_LIMIT,
    total: 5,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  const other = await getMyProducts(tokens.MANAGER_B);
  assert.equal(other.status, 200);
  assert.equal(other.payload.data.products.length, 3);
  for (const product of other.payload.data.products) {
    assert.equal(String(product.storeId), String(stores.STORE_B._id));
  }
});

test("paginates store products sorted by createdAt descending", async () => {
  const first = await getMyProducts(tokens.MANAGER_A, "?page=1&limit=2");

  assert.equal(first.status, 200);
  assert.deepEqual(
    first.payload.data.products.map((product) => product.name),
    [`${stores.STORE_A.name} Product 5`, `${stores.STORE_A.name} Product 4`]
  );
  assert.deepEqual(first.payload.data.pagination, {
    page: 1,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const last = await getMyProducts(tokens.MANAGER_A, "?page=3&limit=2");

  assert.equal(last.status, 200);
  assert.deepEqual(
    last.payload.data.products.map((product) => product.name),
    [`${stores.STORE_A.name} Product 1`]
  );
  assert.deepEqual(last.payload.data.pagination, {
    page: 3,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  const defaults = await getMyProducts(tokens.MANAGER_A);
  assert.equal(defaults.status, 200);
  assert.equal(defaults.payload.data.pagination.page, 1);
  assert.equal(defaults.payload.data.pagination.limit, 12);
  assert.equal(defaults.payload.data.products.length, 5);

  const emptyPage = await getMyProducts(tokens.MANAGER_A, "?page=4&limit=2");
  assert.equal(emptyPage.status, 200);
  assert.deepEqual(emptyPage.payload.data.products, []);
  assert.equal(emptyPage.payload.data.pagination.total, 5);
});

test("enforces the maximum limit and rejects invalid pagination parameters", async () => {
  const capped = await getMyProducts(tokens.MANAGER_A, "?limit=500");

  assert.equal(capped.status, 200);
  assert.equal(capped.payload.data.pagination.limit, MAX_PRODUCTS_LIMIT);

  for (const query of [
    "?page=0",
    "?page=-1",
    "?page=abc",
    "?page=1.5",
    "?limit=0",
    "?limit=-5",
    "?limit=abc",
  ]) {
    const { status, payload } = await getMyProducts(tokens.MANAGER_A, query);
    assert.equal(status, 400, `Expected 400 for ${query}`);
    assert.equal(payload.success, false);
  }
});

test("returns 409 when the manager has no active store", async () => {
  for (const token of [tokens.MANAGER_NO_STORE, tokens.MANAGER_INACTIVE_STORE]) {
    const { status, payload } = await getMyProducts(token);

    assert.equal(status, 409);
    assert.equal(payload.success, false);
    assert.match(payload.message, /active store/i);
  }
});

test("requires authentication and the STORE_MANAGER role", async () => {
  const noToken = await getMyProducts(null);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.success, false);

  for (const token of [tokens.ADMIN, tokens.CUSTOMER]) {
    const { status, payload } = await getMyProducts(token);
    assert.equal(status, 403);
    assert.equal(payload.success, false);
  }
});
