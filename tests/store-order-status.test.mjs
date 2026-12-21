import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://store-order-status-test.local";
const AUDIENCE = "store-order-status-test.local";
const TEST_PREFIX = "store-order-status-test-";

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
const products = {};
const createdUserIds = [];
const createdStoreIds = [];
const createdProductIds = [];
const createdOrderIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "store-order-status-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function updateOrderStatus(orderId, token, body, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(
    `${apiBaseUrl}/api/v1/orders/${orderId}/status${query}`,
    {
      method: "PATCH",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }
  );
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function getStoreOrders(token) {
  const response = await fetch(`${apiBaseUrl}/api/v1/orders/store-orders`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function itemA1(overrides = {}) {
  return {
    productId: products.A1._id,
    name: "Organic Apples",
    storeId: stores.STORE_A._id,
    storeName: stores.STORE_A.name,
    price: 2,
    quantity: 2,
    subtotal: 4,
    ...overrides,
  };
}

function itemA2Legacy(overrides = {}) {
  return {
    productId: products.A2._id,
    name: "Fresh Carrots",
    price: 1.5,
    quantity: 2,
    subtotal: 3,
    ...overrides,
  };
}

function itemB1(overrides = {}) {
  return {
    productId: products.B1._id,
    name: "Baker Bread",
    storeId: stores.STORE_B._id,
    storeName: stores.STORE_B.name,
    price: 3,
    quantity: 1,
    subtotal: 3,
    ...overrides,
  };
}

async function insertOrder({ items, ...overrides }) {
  const now = new Date();
  const order = {
    userId: new ObjectId(users.CUSTOMER),
    deliveryInfo: {
      customerName: "Store Order Status Customer",
      contactNumber: "555-0100",
      address: "10 Orchard Lane",
    },
    items,
    totalAmount: items.reduce((sum, item) => sum + item.subtotal, 0),
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  const result = await db.collection("orders").insertOne(order);
  createdOrderIds.push(result.insertedId);
  return { ...order, _id: result.insertedId };
}

async function getOrderFromDb(orderId) {
  return db.collection("orders").findOne({ _id: orderId });
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  privateKey = keys.privateKey;
  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "store-order-status-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}`;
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
    ["CUSTOMER", "CUSTOMER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Store Order Status ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    createdUserIds.push(result.insertedId);
    users[key] = result.insertedId;
    tokens[key] = await signToken(String(result.insertedId));
  }

  for (const [key, name, managerKey, isActive] of [
    ["STORE_A", "Store A", "MANAGER_A", true],
    ["STORE_B", "Store B", "MANAGER_B", true],
    ["STORE_INACTIVE", "Store Inactive", "MANAGER_INACTIVE_STORE", false],
  ]) {
    const doc = {
      name: `${TEST_PREFIX}${name}`,
      managerId: users[managerKey],
      isActive,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("stores").insertOne(doc);
    createdStoreIds.push(result.insertedId);
    stores[key] = { ...doc, _id: result.insertedId };
  }

  for (const [key, storeKey, name, price] of [
    ["A1", "STORE_A", "Organic Apples", 2],
    ["A2", "STORE_A", "Fresh Carrots", 1.5],
    ["B1", "STORE_B", "Baker Bread", 3],
  ]) {
    const doc = {
      name,
      description: `${name} description`,
      categoryId: new ObjectId(),
      categoryName: "Test Category",
      storeId: stores[storeKey]._id,
      storeName: stores[storeKey].name,
      imageUrl: "https://placehold.co/600x400?text=test",
      imagePublicId: `test/product-${key}`,
      price,
      discountedPrice: null,
      unit: "1 kg",
      stockQuantity: 20,
      availability: true,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("products").insertOne(doc);
    createdProductIds.push(result.insertedId);
    products[key] = { ...doc, _id: result.insertedId };
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
  }
  if (createdProductIds.length > 0) {
    await db
      .collection("products")
      .deleteMany({ _id: { $in: createdProductIds } });
  }
  if (createdStoreIds.length > 0) {
    await db.collection("stores").deleteMany({ _id: { $in: createdStoreIds } });
  }
  if (createdUserIds.length > 0) {
    await db.collection("user").deleteMany({ _id: { $in: createdUserIds } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  if (jwksServer) {
    await new Promise((resolve) => jwksServer.close(resolve));
  }
  await client.close();
});

test("supports valid lifecycle transitions and rejects invalid ones", async () => {
  const order = await insertOrder({ items: [itemA1()] });
  const orderId = String(order._id);
  const storeAKey = String(stores.STORE_A._id);

  const confirmed = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "CONFIRMED",
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.payload.success, true);
  assert.equal(confirmed.payload.data.orderStatus, "CONFIRMED");
  assert.equal(confirmed.payload.data.overallOrderStatus, "CONFIRMED");
  assert.equal(confirmed.payload.data.paymentStatus, "UNPAID");

  let saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "CONFIRMED");
  assert.equal(saved.paymentStatus, "UNPAID");
  assert.equal(saved.storeStatuses[storeAKey], "CONFIRMED");

  for (const [body, expectedStatus] of [
    [{ orderStatus: "PENDING" }, 409],
    [{ orderStatus: "READY_FOR_PICKUP" }, 409],
    [{ orderStatus: "DELIVERED" }, 409],
    [{ orderStatus: "CANCELLED" }, 400],
    [{ orderStatus: "NOT_A_STATUS" }, 400],
    [{}, 400],
  ]) {
    const invalid = await updateOrderStatus(orderId, tokens.MANAGER_A, body);
    assert.equal(invalid.status, expectedStatus, JSON.stringify(body));
    assert.equal(invalid.payload.success, false);
  }

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "CONFIRMED");
  assert.equal(saved.statusVersion, 1);

  for (const nextStatus of [
    "PROCESSING",
    "READY_FOR_PICKUP",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ]) {
    const result = await updateOrderStatus(orderId, tokens.MANAGER_A, {
      orderStatus: nextStatus,
    });
    assert.equal(result.status, 200);
    assert.equal(result.payload.data.orderStatus, nextStatus);
    assert.equal(result.payload.data.overallOrderStatus, nextStatus);
  }

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "DELIVERED");
  assert.equal(saved.storeStatuses[storeAKey], "DELIVERED");
  assert.equal(saved.paymentStatus, "UNPAID");
});

test("rejects cross-manager access and ignores frontend-supplied storeId", async () => {
  const order = await insertOrder({ items: [itemA1()] });
  const orderId = String(order._id);
  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);

  const crossManager = await updateOrderStatus(
    orderId,
    tokens.MANAGER_B,
    { orderStatus: "CONFIRMED", storeId: storeAKey },
    `?storeId=${storeAKey}`
  );
  assert.equal(crossManager.status, 403);
  assert.equal(crossManager.payload.success, false);

  let saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "PENDING");
  assert.equal(saved.storeStatuses, undefined);

  const ownManagerWithSpoofedStore = await updateOrderStatus(
    orderId,
    tokens.MANAGER_A,
    { orderStatus: "CONFIRMED", storeId: storeBKey },
    `?storeId=${storeBKey}`
  );
  assert.equal(ownManagerWithSpoofedStore.status, 200);
  assert.equal(ownManagerWithSpoofedStore.payload.data.storeId, storeAKey);

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "CONFIRMED");
  assert.equal(saved.storeStatuses[storeAKey], "CONFIRMED");
  assert.equal(saved.storeStatuses[storeBKey], undefined);
});

test("supports legacy order ownership resolution through product records", async () => {
  const order = await insertOrder({ items: [itemA2Legacy()] });
  const orderId = String(order._id);
  const storeAKey = String(stores.STORE_A._id);

  const crossManager = await updateOrderStatus(orderId, tokens.MANAGER_B, {
    orderStatus: "CONFIRMED",
  });
  assert.equal(crossManager.status, 403);

  const savedAfterRejected = await getOrderFromDb(order._id);
  assert.equal(savedAfterRejected.orderStatus, "PENDING");

  const confirmed = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "CONFIRMED",
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.payload.data.orderStatus, "CONFIRMED");

  const processing = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "PROCESSING",
  });
  assert.equal(processing.status, 200);

  const saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "PROCESSING");
  assert.equal(saved.storeStatuses[storeAKey], "PROCESSING");
});

test("prevents managers from changing paymentStatus", async () => {
  const paidOrder = await insertOrder({
    items: [itemA1()],
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
  });
  const paidResult = await updateOrderStatus(
    String(paidOrder._id),
    tokens.MANAGER_A,
    { orderStatus: "PROCESSING", paymentStatus: "UNPAID" }
  );
  assert.equal(paidResult.status, 200);
  assert.equal(paidResult.payload.data.paymentStatus, "PAID");

  let savedPaid = await getOrderFromDb(paidOrder._id);
  assert.equal(savedPaid.orderStatus, "PROCESSING");
  assert.equal(savedPaid.paymentStatus, "PAID");

  const unpaidOrder = await insertOrder({
    items: [itemA1()],
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
  });
  const unpaidResult = await updateOrderStatus(
    String(unpaidOrder._id),
    tokens.MANAGER_A,
    { orderStatus: "PROCESSING", paymentStatus: "PAID" }
  );
  assert.equal(unpaidResult.status, 200);
  assert.equal(unpaidResult.payload.data.paymentStatus, "UNPAID");

  const savedUnpaid = await getOrderFromDb(unpaidOrder._id);
  assert.equal(savedUnpaid.orderStatus, "PROCESSING");
  assert.equal(savedUnpaid.paymentStatus, "UNPAID");

  const paymentOnly = await updateOrderStatus(
    String(unpaidOrder._id),
    tokens.MANAGER_A,
    { paymentStatus: "PAID" }
  );
  assert.equal(paymentOnly.status, 400);
  savedPaid = await getOrderFromDb(unpaidOrder._id);
  assert.equal(savedPaid.paymentStatus, "UNPAID");
});

test("keeps mixed-store orders safe until every store is delivered", async () => {
  const originalItems = [
    itemA1(),
    itemB1(),
    itemA2Legacy({ quantity: 1, subtotal: 1.5 }),
  ];
  const order = await insertOrder({
    items: originalItems,
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
  });
  const orderId = String(order._id);
  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);

  const processingA = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "PROCESSING",
  });
  assert.equal(processingA.status, 200);
  assert.equal(processingA.payload.data.orderStatus, "PROCESSING");
  assert.equal(processingA.payload.data.overallOrderStatus, "CONFIRMED");

  let saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "CONFIRMED");
  assert.equal(saved.storeStatuses[storeAKey], "PROCESSING");
  assert.equal(saved.storeStatuses[storeBKey], "CONFIRMED");
  assert.equal(saved.paymentStatus, "PAID");
  assert.deepEqual(saved.items, originalItems);

  for (const nextStatus of [
    "READY_FOR_PICKUP",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ]) {
    const result = await updateOrderStatus(orderId, tokens.MANAGER_A, {
      orderStatus: nextStatus,
    });
    assert.equal(result.status, 200);
  }

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.storeStatuses[storeAKey], "DELIVERED");
  assert.equal(saved.storeStatuses[storeBKey], "CONFIRMED");
  assert.notEqual(saved.orderStatus, "DELIVERED");
  assert.equal(saved.orderStatus, "CONFIRMED");
  assert.deepEqual(saved.items, originalItems);

  const managerAOrders = await getStoreOrders(tokens.MANAGER_A);
  const managerBOrders = await getStoreOrders(tokens.MANAGER_B);
  assert.equal(managerAOrders.status, 200);
  assert.equal(managerBOrders.status, 200);
  assert.equal(
    managerAOrders.payload.data.orders.find((entry) => entry._id === orderId)
      .orderStatus,
    "DELIVERED"
  );
  assert.equal(
    managerBOrders.payload.data.orders.find((entry) => entry._id === orderId)
      .orderStatus,
    "CONFIRMED"
  );

  for (const nextStatus of [
    "PROCESSING",
    "READY_FOR_PICKUP",
    "OUT_FOR_DELIVERY",
  ]) {
    const result = await updateOrderStatus(orderId, tokens.MANAGER_B, {
      orderStatus: nextStatus,
    });
    assert.equal(result.status, 200);
  }

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "OUT_FOR_DELIVERY");

  const deliveredB = await updateOrderStatus(orderId, tokens.MANAGER_B, {
    orderStatus: "DELIVERED",
  });
  assert.equal(deliveredB.status, 200);
  assert.equal(deliveredB.payload.data.overallOrderStatus, "DELIVERED");

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "DELIVERED");
  assert.equal(saved.storeStatuses[storeAKey], "DELIVERED");
  assert.equal(saved.storeStatuses[storeBKey], "DELIVERED");
  assert.deepEqual(saved.items, originalItems);
  assert.equal(saved.paymentStatus, "PAID");
});

test("prevents concurrent and stale status updates from overwriting each other", async () => {
  const order = await insertOrder({
    items: [itemA1()],
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
  });
  const orderId = String(order._id);
  const storeAKey = String(stores.STORE_A._id);

  const results = await Promise.all([
    updateOrderStatus(orderId, tokens.MANAGER_A, { orderStatus: "PROCESSING" }),
    updateOrderStatus(orderId, tokens.MANAGER_A, { orderStatus: "PROCESSING" }),
  ]);

  const statuses = results.map((result) => result.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  let saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "PROCESSING");
  assert.equal(saved.storeStatuses[storeAKey], "PROCESSING");
  assert.equal(saved.statusVersion, 1);

  const staleRepeat = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "PROCESSING",
  });
  assert.equal(staleRepeat.status, 409);
  assert.equal(staleRepeat.payload.success, false);

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "PROCESSING");
  assert.equal(saved.statusVersion, 1);

  const nextValid = await updateOrderStatus(orderId, tokens.MANAGER_A, {
    orderStatus: "READY_FOR_PICKUP",
  });
  assert.equal(nextValid.status, 200);

  saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "READY_FOR_PICKUP");
  assert.equal(saved.statusVersion, 2);
});

test("requires authentication and the STORE_MANAGER role and safely handles missing stores", async () => {
  const order = await insertOrder({ items: [itemA1()] });
  const orderId = String(order._id);

  const noToken = await updateOrderStatus(orderId, null, {
    orderStatus: "CONFIRMED",
  });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.success, false);

  for (const token of [tokens.CUSTOMER, tokens.ADMIN]) {
    const result = await updateOrderStatus(orderId, token, {
      orderStatus: "CONFIRMED",
    });
    assert.equal(result.status, 403);
    assert.equal(result.payload.success, false);
  }

  for (const token of [tokens.MANAGER_NO_STORE, tokens.MANAGER_INACTIVE_STORE]) {
    const result = await updateOrderStatus(orderId, token, {
      orderStatus: "CONFIRMED",
    });
    assert.equal(result.status, 409);
    assert.equal(result.payload.success, false);
    assert.match(result.payload.message, /active store/i);
  }

  const invalidOrderId = await updateOrderStatus(
    "not-a-valid-id",
    tokens.MANAGER_A,
    { orderStatus: "CONFIRMED" }
  );
  assert.equal(invalidOrderId.status, 400);

  const missingOrder = await updateOrderStatus(
    new ObjectId().toString(),
    tokens.MANAGER_A,
    { orderStatus: "CONFIRMED" }
  );
  assert.equal(missingOrder.status, 404);

  const saved = await getOrderFromDb(order._id);
  assert.equal(saved.orderStatus, "PENDING");
});
