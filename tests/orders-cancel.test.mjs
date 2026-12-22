import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { cancelCustomerOrder } from "../src/modules/orders/orders.service.js";
import { createCheckoutSession } from "../src/modules/payments/payments.service.js";

const ISSUER = "http://orders-cancel-test.local";
const AUDIENCE = "orders-cancel-test.local";
const TEST_PREFIX = "orders-cancel-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "orders-cancel-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function cancelOrder(orderId, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(
    `${apiBaseUrl}/api/v1/orders/${orderId}/cancel`,
    { method: "PATCH", headers }
  );
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function buildOrder(overrides = {}) {
  const now = new Date();
  return {
    userId: new ObjectId(users.customerA),
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
    items: [],
    totalAmount: 10,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function insertOrder(overrides = {}) {
  const result = await db.collection("orders").insertOne(buildOrder(overrides));
  createdOrderIds.push(result.insertedId);
  return result.insertedId;
}

before(async () => {
  await connectToMongoDB();

  const { publicKey, privateKey: priv } = await generateKeyPair("EdDSA");
  privateKey = priv;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "orders-cancel-test-key";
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
      name: "Orders Cancel Customer A",
      email: `${TEST_PREFIX}customer-a@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Orders Cancel Customer B",
      email: `${TEST_PREFIX}customer-b@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Orders Cancel Manager",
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
      .collection("payments")
      .deleteMany({ orderId: { $in: createdOrderIds } });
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
  const { status, payload } = await cancelOrder(new ObjectId().toString());
  assert.equal(status, 401);
  assert.equal(payload.success, false);
});

test("rejects non-CUSTOMER roles with 403", async () => {
  const { status, payload } = await cancelOrder(
    new ObjectId().toString(),
    tokens.manager
  );
  assert.equal(status, 403);
  assert.equal(payload.success, false);
});

test("rejects invalid order IDs with 400", async () => {
  const { status, payload } = await cancelOrder(
    "not-a-valid-id",
    tokens.customerA
  );
  assert.equal(status, 400);
  assert.equal(payload.success, false);
});

test("returns 404 for missing orders and orders owned by another customer", async () => {
  const missingResult = await cancelOrder(
    new ObjectId().toString(),
    tokens.customerA
  );
  assert.equal(missingResult.status, 404);
  assert.equal(missingResult.payload.success, false);

  const otherCustomerOrderId = await insertOrder({
    userId: new ObjectId(users.customerB),
  });
  const beforeOrder = await db
    .collection("orders")
    .findOne({ _id: otherCustomerOrderId });

  const ownershipResult = await cancelOrder(
    String(otherCustomerOrderId),
    tokens.customerA
  );
  assert.equal(ownershipResult.status, 404);
  assert.equal(ownershipResult.payload.success, false);

  const afterOrder = await db
    .collection("orders")
    .findOne({ _id: otherCustomerOrderId });
  assert.equal(afterOrder.orderStatus, "PENDING");
  assert.equal(afterOrder.updatedAt.getTime(), beforeOrder.updatedAt.getTime());
});

test("cancels a pending unpaid order owned by the customer", async () => {
  const previousUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
  const createdAt = new Date("2025-12-31T23:00:00.000Z");
  const orderId = await insertOrder({ createdAt, updatedAt: previousUpdatedAt });

  const { status, payload } = await cancelOrder(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(payload.message, "Order cancelled successfully");
  assert.equal(payload.data._id, String(orderId));
  assert.equal(payload.data.orderStatus, "CANCELLED");
  assert.equal(payload.data.paymentStatus, "UNPAID");
  assert.equal(payload.data.createdAt, createdAt.toISOString());
  assert.ok(new Date(payload.data.updatedAt).getTime() > previousUpdatedAt.getTime());

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");
  assert.ok(savedOrder.updatedAt.getTime() > previousUpdatedAt.getTime());
});

test("rejects cancelling PAID orders without modifying them", async () => {
  const paidPendingOrderId = await insertOrder({
    orderStatus: "PENDING",
    paymentStatus: "PAID",
    paidAt: new Date(),
    stripePaymentIntentId: "pi_test_paid",
  });
  const paidConfirmedOrderId = await insertOrder({
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
    paidAt: new Date(),
    stripePaymentIntentId: "pi_test_confirmed",
  });

  for (const orderId of [paidPendingOrderId, paidConfirmedOrderId]) {
    const { status, payload } = await cancelOrder(
      String(orderId),
      tokens.customerA
    );
    assert.equal(status, 409);
    assert.equal(payload.success, false);

    const savedOrder = await db.collection("orders").findOne({ _id: orderId });
    assert.notEqual(savedOrder.orderStatus, "CANCELLED");
    assert.equal(savedOrder.paymentStatus, "PAID");
  }
});

test("rejects cancelling non-pending orders without modifying them", async () => {
  const confirmedOrderId = await insertOrder({
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
  });
  const alreadyCancelledOrderId = await insertOrder({
    orderStatus: "CANCELLED",
    paymentStatus: "UNPAID",
  });

  for (const orderId of [confirmedOrderId, alreadyCancelledOrderId]) {
    const beforeOrder = await db.collection("orders").findOne({ _id: orderId });
    const { status, payload } = await cancelOrder(
      String(orderId),
      tokens.customerA
    );
    assert.equal(status, 409);
    assert.equal(payload.success, false);

    const savedOrder = await db.collection("orders").findOne({ _id: orderId });
    assert.equal(savedOrder.orderStatus, beforeOrder.orderStatus);
    assert.equal(
      savedOrder.updatedAt.getTime(),
      beforeOrder.updatedAt.getTime()
    );
  }
});

test("cancels a confirmed unpaid CASH_ON_DELIVERY order", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const previousUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
  const orderId = await insertOrder({
    paymentMethod: "CASH_ON_DELIVERY",
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
    storeStatuses: {
      [String(storeAId)]: "CONFIRMED",
      [String(storeBId)]: "CONFIRMED",
    },
    updatedAt: previousUpdatedAt,
  });

  const { status, payload } = await cancelOrder(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(payload.data.orderStatus, "CANCELLED");
  assert.equal(payload.data.paymentStatus, "UNPAID");

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");
  assert.equal(savedOrder.paymentMethod, "CASH_ON_DELIVERY");
  assert.deepEqual(savedOrder.storeStatuses, {
    [String(storeAId)]: "CANCELLED",
    [String(storeBId)]: "CANCELLED",
  });
  assert.ok(savedOrder.updatedAt.getTime() > previousUpdatedAt.getTime());
});

test("rejects COD cancellation when processing, delivered, cancelled, or paid", async () => {
  const cases = [
    { orderStatus: "PROCESSING", paymentStatus: "UNPAID" },
    { orderStatus: "DELIVERED", paymentStatus: "UNPAID" },
    { orderStatus: "CANCELLED", paymentStatus: "UNPAID" },
    { orderStatus: "CONFIRMED", paymentStatus: "PAID" },
  ];

  for (const overrides of cases) {
    const orderId = await insertOrder({
      paymentMethod: "CASH_ON_DELIVERY",
      ...overrides,
    });
    const beforeOrder = await db.collection("orders").findOne({ _id: orderId });

    const { status, payload } = await cancelOrder(
      String(orderId),
      tokens.customerA
    );

    assert.equal(status, 409);
    assert.equal(payload.success, false);

    const savedOrder = await db.collection("orders").findOne({ _id: orderId });
    assert.equal(savedOrder.orderStatus, beforeOrder.orderStatus);
    assert.equal(savedOrder.paymentStatus, beforeOrder.paymentStatus);
    assert.equal(savedOrder.updatedAt.getTime(), beforeOrder.updatedAt.getTime());
  }
});

test("rejects confirmed unpaid STRIPE and legacy orders without paymentMethod", async () => {
  const stripeOrderId = await insertOrder({
    paymentMethod: "STRIPE",
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
  });
  const legacyOrderId = await insertOrder({
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
  });

  for (const orderId of [stripeOrderId, legacyOrderId]) {
    const beforeOrder = await db.collection("orders").findOne({ _id: orderId });
    const { status, payload } = await cancelOrder(
      String(orderId),
      tokens.customerA
    );

    assert.equal(status, 409);
    assert.equal(payload.success, false);

    const savedOrder = await db.collection("orders").findOne({ _id: orderId });
    assert.equal(savedOrder.orderStatus, "CONFIRMED");
    assert.equal(savedOrder.paymentStatus, "UNPAID");
    assert.equal(savedOrder.updatedAt.getTime(), beforeOrder.updatedAt.getTime());
  }
});

test("rejects concurrent cancellation attempts with exactly one success", async () => {
  const orderId = await insertOrder();

  const results = await Promise.all([
    cancelOrder(String(orderId), tokens.customerA),
    cancelOrder(String(orderId), tokens.customerA),
  ]);

  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, [200, 409]);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const thirdAttempt = await cancelOrder(String(orderId), tokens.customerA);
  assert.equal(thirdAttempt.status, 409);
});

test("cancels a single-store order and marks its store status CANCELLED", async () => {
  const storeId = new ObjectId();
  const orderId = await insertOrder({
    storeStatuses: { [String(storeId)]: "PENDING" },
  });

  const { status, payload } = await cancelOrder(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.data.orderStatus, "CANCELLED");

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.deepEqual(savedOrder.storeStatuses, {
    [String(storeId)]: "CANCELLED",
  });
});

test("cancels a mixed-store order and marks every store status CANCELLED", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const orderId = await insertOrder({
    storeStatuses: {
      [String(storeAId)]: "PENDING",
      [String(storeBId)]: "PENDING",
    },
  });

  const { status, payload } = await cancelOrder(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.data.orderStatus, "CANCELLED");

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.deepEqual(savedOrder.storeStatuses, {
    [String(storeAId)]: "CANCELLED",
    [String(storeBId)]: "CANCELLED",
  });
});

test("cancels a partially progressed mixed-store order including __unresolved__", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const orderId = await insertOrder({
    storeStatuses: {
      [String(storeAId)]: "PROCESSING",
      [String(storeBId)]: "PENDING",
      __unresolved__: "PENDING",
    },
  });

  const { status, payload } = await cancelOrder(
    String(orderId),
    tokens.customerA
  );

  assert.equal(status, 200);
  assert.equal(payload.data.orderStatus, "CANCELLED");
  assert.equal(payload.data.paymentStatus, "UNPAID");

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.deepEqual(savedOrder.storeStatuses, {
    [String(storeAId)]: "CANCELLED",
    [String(storeBId)]: "CANCELLED",
    __unresolved__: "CANCELLED",
  });
});

test("expires the open Stripe session and pending payment claims when cancelling an unpaid order", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const sessionId = `cs_test_cancel_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  const orderId = await insertOrder({
    storeStatuses: {
      [String(storeAId)]: "PENDING",
      [String(storeBId)]: "PENDING",
    },
    stripeSessionId: sessionId,
  });
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    stripeSessionId: sessionId,
    checkoutUrl,
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  const retrieved = [];
  const expired = [];
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => {
          retrieved.push(id);
          return { id, status: "open", url: checkoutUrl };
        },
        expire: async (id) => {
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    },
  };

  const result = await cancelCustomerOrder({
    userId: users.customerA,
    orderId: String(orderId),
    stripe,
  });

  assert.equal(result.orderStatus, "CANCELLED");
  assert.equal(result.paymentStatus, "UNPAID");
  assert.deepEqual(retrieved, [sessionId]);
  assert.deepEqual(expired, [sessionId]);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");
  assert.deepEqual(savedOrder.storeStatuses, {
    [String(storeAId)]: "CANCELLED",
    [String(storeBId)]: "CANCELLED",
  });

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "EXPIRED");
  assert.ok(savedPayment.updatedAt.getTime() >= now.getTime());
});

test("aborts cancellation with 502 and preserves order and pending claims when Stripe expiration fails and session stays open", async () => {
  const sessionId = `cs_test_cancel_fail_${new ObjectId()}`;
  const orderId = await insertOrder({ stripeSessionId: sessionId });
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    stripeSessionId: sessionId,
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  let expireAttempts = 0;
  let retrieveAttempts = 0;
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => {
          retrieveAttempts += 1;
          return { id, status: "open" };
        },
        expire: async () => {
          expireAttempts += 1;
          throw Object.assign(new Error("Stripe unavailable"), {
            statusCode: 503,
          });
        },
      },
    },
  };

  await assert.rejects(
    () =>
      cancelCustomerOrder({
        userId: users.customerA,
        orderId: String(orderId),
        stripe,
      }),
    (error) => error.statusCode === 502
  );

  assert.equal(expireAttempts, 1);
  assert.equal(retrieveAttempts, 2);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "PENDING");
});

test("rejects cancellation with 409 when Stripe session is already paid/completed", async () => {
  const sessionId = `cs_test_cancel_paid_${new ObjectId()}`;
  const orderId = await insertOrder({ stripeSessionId: sessionId });
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    stripeSessionId: sessionId,
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  let expireAttempts = 0;
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => ({
          id,
          status: "complete",
          payment_status: "paid",
        }),
        expire: async () => {
          expireAttempts += 1;
          throw new Error("expire should not be called");
        },
      },
    },
  };

  await assert.rejects(
    () =>
      cancelCustomerOrder({
        userId: users.customerA,
        orderId: String(orderId),
        stripe,
      }),
    (error) => error.statusCode === 409
  );

  assert.equal(expireAttempts, 0);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "PENDING");
});

test("rejects cancellation with 409 when payment completes concurrently during expiration", async () => {
  const sessionId = `cs_test_cancel_race_paid_${new ObjectId()}`;
  const orderId = await insertOrder({ stripeSessionId: sessionId });
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    stripeSessionId: sessionId,
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  let retrieveAttempts = 0;
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => {
          retrieveAttempts += 1;
          if (retrieveAttempts === 1) {
            return { id, status: "open", payment_status: "unpaid" };
          }
          return { id, status: "complete", payment_status: "paid" };
        },
        expire: async () => {
          throw Object.assign(new Error("Cannot expire completed session"), {
            statusCode: 400,
          });
        },
      },
    },
  };

  await assert.rejects(
    () =>
      cancelCustomerOrder({
        userId: users.customerA,
        orderId: String(orderId),
        stripe,
      }),
    (error) => error.statusCode === 409
  );

  assert.equal(retrieveAttempts, 2);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "PENDING");
});

test("rejects cancellation with 409 when a pending payment claim has no stripeSessionId", async () => {
  const orderId = await insertOrder();
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  await assert.rejects(
    () =>
      cancelCustomerOrder({
        userId: users.customerA,
        orderId: String(orderId),
      }),
    (error) => error.statusCode === 409
  );

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "PENDING");
});

test("rejects cancellation with 409 if stripeSessionId is attached concurrently before commit", async () => {
  const initialSessionId = `cs_test_initial_${new ObjectId()}`;
  const newSessionId = `cs_test_concurrent_${new ObjectId()}`;
  const orderId = await insertOrder({ stripeSessionId: initialSessionId });

  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => ({ id, status: "expired" }),
        expire: async (id) => ({ id, status: "expired" }),
      },
    },
  };

  // Wrap retrieve to simulate a concurrent session attachment right before the atomic update
  const originalRetrieve = stripe.checkout.sessions.retrieve;
  stripe.checkout.sessions.retrieve = async (id) => {
    const res = await originalRetrieve(id);
    await db
      .collection("orders")
      .updateOne({ _id: orderId }, { $set: { stripeSessionId: newSessionId } });
    return res;
  };

  await assert.rejects(
    () =>
      cancelCustomerOrder({
        userId: users.customerA,
        orderId: String(orderId),
        stripe,
      }),
    (error) => error.statusCode === 409
  );

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.stripeSessionId, newSessionId);
});

test("expires newly created Stripe session if createCheckoutSession loses race against cancellation", async () => {
  const orderId = await insertOrder();
  const createdSessionId = `cs_test_lost_race_${new ObjectId()}`;
  const expired = [];

  const stripe = {
    checkout: {
      sessions: {
        create: async () => {
          // Simulate customer cancelling the order while Stripe session creation is in flight
          await db
            .collection("orders")
            .updateOne({ _id: orderId }, { $set: { orderStatus: "CANCELLED" } });
          return {
            id: createdSessionId,
            url: `https://checkout.stripe.com/c/pay/${createdSessionId}`,
            status: "open",
          };
        },
        expire: async (id) => {
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    },
  };

  await assert.rejects(
    () =>
      createCheckoutSession({
        userId: users.customerA,
        orderId: String(orderId),
        stripe,
      }),
    (error) => error.statusCode === 409
  );

  assert.deepEqual(expired, [createdSessionId]);

  const savedClaim = await db.collection("payments").findOne({
    orderId,
    stripeSessionId: createdSessionId,
  });
  assert.equal(savedClaim.status, "EXPIRED");
});

test("does not expire a non-open Stripe session when cancelling an unpaid order", async () => {
  const sessionId = `cs_test_cancel_closed_${new ObjectId()}`;
  const orderId = await insertOrder({ stripeSessionId: sessionId });
  const now = new Date();
  const pendingClaim = await db.collection("payments").insertOne({
    orderId,
    userId: new ObjectId(users.customerA),
    stripeSessionId: sessionId,
    amount: 10,
    amountCents: 1000,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  let expireAttempts = 0;
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id) => ({ id, status: "expired" }),
        expire: async () => {
          expireAttempts += 1;
          throw new Error("expire should not be called");
        },
      },
    },
  };

  const result = await cancelCustomerOrder({
    userId: users.customerA,
    orderId: String(orderId),
    stripe,
  });

  assert.equal(result.orderStatus, "CANCELLED");
  assert.equal(result.paymentStatus, "UNPAID");
  assert.equal(expireAttempts, 0);

  const savedPayment = await db
    .collection("payments")
    .findOne({ _id: pendingClaim.insertedId });
  assert.equal(savedPayment.status, "EXPIRED");
});
