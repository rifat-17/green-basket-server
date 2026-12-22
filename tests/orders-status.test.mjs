import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://orders-status-test.local";
const AUDIENCE = "orders-status-test.local";
const TEST_PREFIX = "orders-status-test-";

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
const createdUserIds = [];
const createdOrderIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "orders-status-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function fetchOrderStatus(orderId, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/orders/${orderId}`, {
    headers,
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();

  const { publicKey, privateKey: priv } = await generateKeyPair("EdDSA");
  privateKey = priv;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "orders-status-test-key";
  publicJwk.alg = "EdDSA";
  publicJwk.use = "sig";

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksAddr = jwksServer.address();

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksAddr.port}`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiAddr = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

  const now = new Date();
  const userDocs = [
    {
      name: "Order Status Customer A",
      email: `${TEST_PREFIX}customer-a@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Order Status Customer B",
      email: `${TEST_PREFIX}customer-b@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Order Status Manager",
      email: `${TEST_PREFIX}manager@example.com`,
      role: "STORE_MANAGER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
  ];

  const insertResult = await db.collection("user").insertMany(userDocs);
  const [customerAId, customerBId, managerId] = Object.values(
    insertResult.insertedIds
  );

  createdUserIds.push(customerAId, customerBId, managerId);
  users.customerA = String(customerAId);
  users.customerB = String(customerBId);
  users.manager = String(managerId);

  tokens.customerA = await signToken(users.customerA);
  tokens.customerB = await signToken(users.customerB);
  tokens.manager = await signToken(users.manager);
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db
      .collection("orders")
      .deleteMany({ _id: { $in: createdOrderIds } });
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

test("rejects unauthenticated requests with 401", async () => {
  const { status } = await fetchOrderStatus(new ObjectId().toString());
  assert.equal(status, 401);
});

test("rejects non-CUSTOMER roles with 403", async () => {
  const { status } = await fetchOrderStatus(
    new ObjectId().toString(),
    tokens.manager
  );
  assert.equal(status, 403);
});

test("rejects invalid orderId with 400", async () => {
  const { status, payload } = await fetchOrderStatus(
    "not-a-valid-id",
    tokens.customerA
  );
  assert.equal(status, 400);
  assert.equal(payload.success, false);
});

test("returns 404 when order does not exist", async () => {
  const { status, payload } = await fetchOrderStatus(
    new ObjectId().toString(),
    tokens.customerA
  );
  assert.equal(status, 404);
  assert.equal(payload.success, false);
});

test("returns 404 when order belongs to another customer", async () => {
  const now = new Date();
  const insertResult = await db.collection("orders").insertOne({
    userId: new ObjectId(users.customerB),
    deliveryInfo: {
      customerName: "Customer B",
      contactNumber: "555-0102",
      address: "456 Oak St",
    },
    items: [],
    totalAmount: 42.5,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
  });
  createdOrderIds.push(insertResult.insertedId);

  const { status, payload } = await fetchOrderStatus(
    String(insertResult.insertedId),
    tokens.customerA
  );
  assert.equal(status, 404);
  assert.equal(payload.success, false);
});

test("returns only allowed order status fields for the owning customer", async () => {
  const createdAt = new Date("2026-12-20T10:00:00.000Z");
  const paidAt = new Date("2026-12-20T10:02:00.000Z");
  const insertResult = await db.collection("orders").insertOne({
    userId: new ObjectId(users.customerA),
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
    items: [{ productId: new ObjectId(), name: "Apples", price: 5, quantity: 2, subtotal: 10 }],
    totalAmount: 10,
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
    stripeSessionId: "cs_test_secret",
    stripePaymentIntentId: "pi_test_secret",
    paidAt,
    createdAt,
    updatedAt: paidAt,
  });
  createdOrderIds.push(insertResult.insertedId);

  const { status, payload } = await fetchOrderStatus(
    String(insertResult.insertedId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.deepEqual(Object.keys(payload.data).sort(), [
    "_id",
    "createdAt",
    "orderStatus",
    "paidAt",
    "paymentMethod",
    "paymentStatus",
    "storeStatuses",
    "totalAmount",
  ]);
  assert.equal(payload.data._id, String(insertResult.insertedId));
  assert.equal(payload.data.paymentMethod, null);
  assert.equal(payload.data.paymentStatus, "PAID");
  assert.equal(payload.data.orderStatus, "CONFIRMED");
  assert.equal(payload.data.totalAmount, 10);
  assert.equal(payload.data.paidAt, paidAt.toISOString());
  assert.equal(payload.data.createdAt, createdAt.toISOString());
  assert.deepEqual(payload.data.storeStatuses, [
    { storeId: null, storeName: null, status: "CONFIRMED" },
  ]);
});

test("exposes mixed-store cancellation statuses in order details", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const createdAt = new Date("2026-12-20T10:00:00.000Z");
  const orderId = new ObjectId();

  await db.collection("orders").insertOne({
    _id: orderId,
    userId: new ObjectId(users.customerA),
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
    items: [
      {
        productId: new ObjectId(),
        name: "Apples",
        storeId: storeAId,
        storeName: "Store A",
        price: 2,
        quantity: 1,
        subtotal: 2,
      },
      {
        productId: new ObjectId(),
        name: "Bread",
        storeId: storeBId,
        storeName: "Store B",
        price: 3,
        quantity: 1,
        subtotal: 3,
      },
    ],
    totalAmount: 5,
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
    storeStatuses: {
      [String(storeAId)]: "CANCELLED",
      [String(storeBId)]: "CONFIRMED",
    },
    createdAt,
    updatedAt: createdAt,
  });
  createdOrderIds.push(orderId);

  const { status, payload } = await fetchOrderStatus(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.deepEqual(payload.data.storeStatuses, [
    {
      storeId: String(storeAId),
      storeName: "Store A",
      status: "CANCELLED",
    },
    {
      storeId: String(storeBId),
      storeName: "Store B",
      status: "CONFIRMED",
    },
  ]);
});
