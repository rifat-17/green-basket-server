import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ORDER_STATUS } from "../src/modules/orders/orders.constant.js";
import { PAYMENT_SESSION_STATUS } from "../src/modules/payments/payments.constant.js";

const ISSUER = "http://admin-transactions-test.local";
const AUDIENCE = "admin-transactions-test.local";
const TEST_PREFIX = "admin-transactions-test-";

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
const createdPaymentIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-transactions-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function getTransactions(token, query = "") {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(
    `${apiBaseUrl}/api/v1/payments/admin/transactions${query}`,
    { headers }
  );
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();

  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  publicJwk.kid = "admin-transactions-test-key";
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

  const order1Id = new ObjectId();
  const order2Id = new ObjectId();
  const order3Id = new ObjectId();
  createdOrderIds.push(order1Id, order2Id, order3Id);

  await db.collection("orders").insertMany([
    {
      _id: order1Id,
      userId: users.CUSTOMER,
      deliveryInfo: {
        customerName: "Delivery Fallback Name",
        contactNumber: "555-0101",
        address: "101 Test Ave",
      },
      items: [],
      totalAmount: 45.5,
      orderStatus: ORDER_STATUS.CONFIRMED,
      paymentStatus: "PAID",
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: order2Id,
      userId: users.CUSTOMER,
      deliveryInfo: {
        customerName: "Delivery Fallback Name",
        contactNumber: "555-0101",
        address: "101 Test Ave",
      },
      items: [],
      totalAmount: 20.0,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: "UNPAID",
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: order3Id,
      userId: users.CUSTOMER,
      deliveryInfo: {
        customerName: "Delivery Fallback Name",
        contactNumber: "555-0101",
        address: "101 Test Ave",
      },
      items: [],
      totalAmount: 30.0,
      orderStatus: ORDER_STATUS.CANCELLED,
      paymentStatus: "UNPAID",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const payment1Id = new ObjectId();
  const payment2Id = new ObjectId();
  const payment3Id = new ObjectId();
  createdPaymentIds.push(payment1Id, payment2Id, payment3Id);

  const futureBase = Date.now() + 60_000;
  await db.collection("payments").insertMany([
    {
      _id: payment1Id,
      orderId: order1Id,
      userId: users.CUSTOMER,
      stripeSessionId: `${TEST_PREFIX}cs_1`,
      stripePaymentIntentId: `${TEST_PREFIX}pi_1`,
      amount: 45.5,
      amountCents: 4550,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.SUCCEEDED,
      paidAt: new Date(futureBase + 3000),
      createdAt: new Date(futureBase + 3000),
      updatedAt: new Date(futureBase + 3000),
    },
    {
      _id: payment2Id,
      orderId: order2Id,
      userId: users.CUSTOMER,
      stripeSessionId: `${TEST_PREFIX}cs_2`,
      amount: 20.0,
      amountCents: 2000,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.PENDING,
      createdAt: new Date(futureBase + 2000),
      updatedAt: new Date(futureBase + 2000),
    },
    {
      _id: payment3Id,
      orderId: order3Id,
      userId: users.CUSTOMER,
      stripeSessionId: `${TEST_PREFIX}cs_3`,
      amount: 30.0,
      amountCents: 3000,
      currency: "usd",
      status: PAYMENT_SESSION_STATUS.FAILED,
      createdAt: new Date(futureBase + 1000),
      updatedAt: new Date(futureBase + 1000),
    },
  ]);

  users.orderIds = { order1Id, order2Id, order3Id };
  users.paymentIds = { payment1Id, payment2Id, payment3Id };
});

after(async () => {
  await Promise.all([
    createdPaymentIds.length
      ? db.collection("payments").deleteMany({ _id: { $in: createdPaymentIds } })
      : Promise.resolve(),
    createdOrderIds.length
      ? db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } })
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

test("rejects unauthenticated and non-ADMIN requests to GET /api/v1/payments/admin/transactions", async () => {
  const unauthRes = await getTransactions();
  assert.equal(unauthRes.status, 401);

  const customerRes = await getTransactions(tokens.CUSTOMER);
  assert.equal(customerRes.status, 403);

  const managerRes = await getTransactions(tokens.STORE_MANAGER);
  assert.equal(managerRes.status, 403);
});

test("validates status, page, and limit query parameters", async () => {
  const badStatus = await getTransactions(tokens.ADMIN, "?status=INVALID");
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.payload?.success, false);

  const badPage = await getTransactions(tokens.ADMIN, "?page=0");
  assert.equal(badPage.status, 400);

  const badLimit = await getTransactions(tokens.ADMIN, "?limit=abc");
  assert.equal(badLimit.status, 400);
});

test("returns transaction details joined with customer and order data", async () => {
  const { status, payload } = await getTransactions(tokens.ADMIN, "?limit=10&page=1");
  assert.equal(status, 200);
  assert.equal(payload?.success, true);

  const { transactions, pagination } = payload.data;
  assert.ok(Array.isArray(transactions));
  assert.equal(pagination.page, 1);
  assert.equal(pagination.limit, 10);

  const tx1 = transactions.find(
    (item) => item.id === String(users.paymentIds.payment1Id)
  );
  assert.ok(tx1);
  assert.equal(tx1.transactionId, `${TEST_PREFIX}pi_1`);
  assert.equal(tx1.orderNumber, String(users.orderIds.order1Id));
  assert.equal(tx1.customerName, `${TEST_PREFIX}CUSTOMER`);
  assert.equal(tx1.customerEmail, `${TEST_PREFIX}customer@example.com`);
  assert.equal(tx1.amount, 45.5);
  assert.equal(tx1.paymentStatus, PAYMENT_SESSION_STATUS.SUCCEEDED);
});

test("filters transactions by status and supports pagination", async () => {
  const succeededRes = await getTransactions(
    tokens.ADMIN,
    "?status=SUCCEEDED&limit=10&page=1"
  );
  assert.equal(succeededRes.status, 200);
  assert.ok(
    succeededRes.payload.data.transactions.every(
      (item) => item.paymentStatus === PAYMENT_SESSION_STATUS.SUCCEEDED
    )
  );
  assert.ok(
    succeededRes.payload.data.transactions.some(
      (item) => item.id === String(users.paymentIds.payment1Id)
    )
  );

  const page1 = await getTransactions(tokens.ADMIN, "?page=1&limit=1");
  const page2 = await getTransactions(tokens.ADMIN, "?page=2&limit=1");
  assert.equal(page1.status, 200);
  assert.equal(page2.status, 200);
  assert.equal(page1.payload.data.transactions.length, 1);
  assert.equal(page2.payload.data.transactions.length, 1);
  assert.notEqual(
    page1.payload.data.transactions[0].id,
    page2.payload.data.transactions[0].id
  );
  assert.equal(page1.payload.data.pagination.hasNextPage, true);
  assert.equal(page2.payload.data.pagination.hasPreviousPage, true);
});
