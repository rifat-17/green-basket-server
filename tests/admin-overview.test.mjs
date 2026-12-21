import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ORDER_STATUS } from "../src/modules/orders/orders.constant.js";
import { PAYMENT_SESSION_STATUS } from "../src/modules/payments/payments.constant.js";

const ISSUER = "http://admin-overview-test.local";
const AUDIENCE = "admin-overview-test.local";
const TEST_PREFIX = "admin-overview-test-";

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
const createdStoreIds = [];
const createdProductIds = [];
const createdOrderIds = [];
const createdPaymentIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-overview-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function getAdminOverview(token) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${apiBaseUrl}/api/v1/analytics/admin/overview`, {
    headers,
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();

  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  publicJwk.kid = "admin-overview-test-key";
  publicJwk.alg = "EdDSA";
  publicJwk.use = "sig";

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });

  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksAddress = jwksServer.address();

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksAddress.port}/jwks`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiAddress = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${apiAddress.port}`;

  const now = new Date();
  for (const role of ["ADMIN", "STORE_MANAGER", "CUSTOMER"]) {
    const id = new ObjectId();
    createdUserIds.push(id);
    users[role] = id;

    await db.collection("user").insertOne({
      _id: id,
      name: `${TEST_PREFIX}${role}`,
      email: `${TEST_PREFIX}${role.toLowerCase()}@example.com`,
      role,
      createdAt: now,
      updatedAt: now,
    });

    tokens[role] = await signToken(String(id));
  }
});

after(async () => {
  await Promise.all([
    createdPaymentIds.length
      ? db.collection("payments").deleteMany({ _id: { $in: createdPaymentIds } })
      : Promise.resolve(),
    createdOrderIds.length
      ? db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } })
      : Promise.resolve(),
    createdProductIds.length
      ? db.collection("products").deleteMany({ _id: { $in: createdProductIds } })
      : Promise.resolve(),
    createdStoreIds.length
      ? db.collection("stores").deleteMany({ _id: { $in: createdStoreIds } })
      : Promise.resolve(),
    createdUserIds.length
      ? db.collection("user").deleteMany({ _id: { $in: createdUserIds } })
      : Promise.resolve(),
  ]);

  await new Promise((resolve) => apiServer.close(resolve));
  await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

test("rejects unauthenticated requests to GET /api/v1/analytics/admin/overview", async () => {
  const { status, payload } = await getAdminOverview();
  assert.equal(status, 401);
  assert.equal(payload?.success, false);
});

test("rejects CUSTOMER and STORE_MANAGER from GET /api/v1/analytics/admin/overview", async () => {
  const customerRes = await getAdminOverview(tokens.CUSTOMER);
  assert.equal(customerRes.status, 403);
  assert.equal(customerRes.payload?.success, false);

  const managerRes = await getAdminOverview(tokens.STORE_MANAGER);
  assert.equal(managerRes.status, 403);
  assert.equal(managerRes.payload?.success, false);
});

test("returns aggregated admin overview stats and sums only SUCCEEDED payment amounts", async () => {
  const baselineRes = await getAdminOverview(tokens.ADMIN);
  assert.equal(baselineRes.status, 200);
  assert.equal(baselineRes.payload?.success, true);
  const beforeData = baselineRes.payload.data;

  const now = new Date();
  const extraCustomerId = new ObjectId();
  const extraManagerId = new ObjectId();
  createdUserIds.push(extraCustomerId, extraManagerId);

  await db.collection("user").insertMany([
    {
      _id: extraCustomerId,
      name: `${TEST_PREFIX}extra-customer`,
      email: `${TEST_PREFIX}extra-customer@example.com`,
      role: "CUSTOMER",
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: extraManagerId,
      name: `${TEST_PREFIX}extra-manager`,
      email: `${TEST_PREFIX}extra-manager@example.com`,
      role: "STORE_MANAGER",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const storeId = new ObjectId();
  createdStoreIds.push(storeId);
  await db.collection("stores").insertOne({
    _id: storeId,
    name: `${TEST_PREFIX}Store`,
    managerId: extraManagerId,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  const productIds = [new ObjectId(), new ObjectId()];
  createdProductIds.push(...productIds);
  await db.collection("products").insertMany(
    productIds.map((productId, index) => ({
      _id: productId,
      name: `${TEST_PREFIX}Product-${index}`,
      description: "Test product",
      categoryId: new ObjectId(),
      categoryName: "Test",
      storeId,
      storeName: `${TEST_PREFIX}Store`,
      imageUrl: "https://placehold.co/600x400?text=test",
      imagePublicId: `test/${TEST_PREFIX}${index}`,
      price: 15,
      discountedPrice: null,
      unit: "1 kg",
      stockQuantity: 10,
      availability: true,
      createdAt: now,
      updatedAt: now,
    }))
  );

  const pendingOrderId = new ObjectId();
  const deliveredOrderId = new ObjectId();
  const confirmedOrderId = new ObjectId();
  createdOrderIds.push(pendingOrderId, deliveredOrderId, confirmedOrderId);

  await db.collection("orders").insertMany([
    {
      _id: pendingOrderId,
      userId: extraCustomerId,
      deliveryInfo: {
        customerName: "Test Customer",
        contactNumber: "555-0100",
        address: "1 Test St",
      },
      items: [],
      totalAmount: 25.5,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: "UNPAID",
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: deliveredOrderId,
      userId: extraCustomerId,
      deliveryInfo: {
        customerName: "Test Customer",
        contactNumber: "555-0100",
        address: "1 Test St",
      },
      items: [],
      totalAmount: 42.25,
      orderStatus: ORDER_STATUS.DELIVERED,
      paymentStatus: "PAID",
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: confirmedOrderId,
      userId: extraCustomerId,
      deliveryInfo: {
        customerName: "Test Customer",
        contactNumber: "555-0100",
        address: "1 Test St",
      },
      items: [],
      totalAmount: 19.99,
      orderStatus: ORDER_STATUS.CONFIRMED,
      paymentStatus: "PAID",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const paymentIds = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()];
  createdPaymentIds.push(...paymentIds);

  await db.collection("payments").insertMany([
    {
      _id: paymentIds[0],
      orderId: deliveredOrderId,
      userId: extraCustomerId,
      stripeSessionId: `${TEST_PREFIX}sess-1`,
      amount: 42.25,
      amountCents: 4225,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.SUCCEEDED,
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: paymentIds[1],
      orderId: confirmedOrderId,
      userId: extraCustomerId,
      stripeSessionId: `${TEST_PREFIX}sess-2`,
      amount: 19.99,
      amountCents: 1999,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.SUCCEEDED,
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: paymentIds[2],
      orderId: pendingOrderId,
      userId: extraCustomerId,
      stripeSessionId: `${TEST_PREFIX}sess-3`,
      amount: 25.5,
      amountCents: 2550,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.PENDING,
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: paymentIds[3],
      orderId: pendingOrderId,
      userId: extraCustomerId,
      stripeSessionId: `${TEST_PREFIX}sess-4`,
      amount: 99.0,
      amountCents: 9900,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.FAILED,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const afterRes = await getAdminOverview(tokens.ADMIN);
  assert.equal(afterRes.status, 200);
  assert.equal(afterRes.payload?.success, true);

  const afterData = afterRes.payload.data;
  assert.equal(afterData.totalCustomers - beforeData.totalCustomers, 1);
  assert.equal(afterData.totalStoreManagers - beforeData.totalStoreManagers, 1);
  assert.equal(afterData.totalStores - beforeData.totalStores, 1);
  assert.equal(afterData.totalProducts - beforeData.totalProducts, 2);
  assert.equal(afterData.totalOrders - beforeData.totalOrders, 3);
  assert.equal(afterData.pendingOrders - beforeData.pendingOrders, 1);
  assert.equal(afterData.deliveredOrders - beforeData.deliveredOrders, 1);
  assert.equal(
    Math.round((afterData.totalRevenue - beforeData.totalRevenue) * 100) / 100,
    62.24
  );
});
