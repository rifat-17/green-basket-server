import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensurePaymentIndexes } from "../src/modules/payments/payments.model.js";
import { verifyCheckoutSession } from "../src/modules/payments/payments.service.js";

const ISSUER = "http://payments-verify-test.local";
const AUDIENCE = "payments-verify-test.local";
const TEST_PREFIX = "payments-verify-test-";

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

const createdOrderIds = [];
const createdUserIds = [];
const users = {};
const tokens = {};

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "payments-verify-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

function makeStripe({ retrieve }) {
  return {
    checkout: {
      sessions: {
        retrieve,
      },
    },
  };
}

function failCollectionMethodOnce({ collectionName, methodName, error }) {
  const originalDbCollection = db.collection;
  let remaining = 1;

  db.collection = function patchedCollection(name, ...args) {
    const collection = originalDbCollection.call(this, name, ...args);

    if (name !== collectionName || remaining <= 0) {
      return collection;
    }

    return new Proxy(collection, {
      get(target, prop, receiver) {
        if (prop === methodName && remaining > 0) {
          return async () => {
            remaining -= 1;
            db.collection = originalDbCollection;
            throw error;
          };
        }

        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  return () => {
    db.collection = originalDbCollection;
  };
}

async function seedOrderAndPayment({
  userId = new ObjectId(),
  totalAmount = 42.5,
  items = [],
  orderStatus = "PENDING",
  paymentStatus = "UNPAID",
  sessionId = `cs_test_verify_${new ObjectId()}`,
} = {}) {
  const orderId = new ObjectId();
  const now = new Date();
  createdOrderIds.push(orderId);

  await db.collection("orders").insertOne({
    _id: orderId,
    userId,
    deliveryInfo: {
      customerName: "Verify Session Customer",
      contactNumber: "+15550199",
      address: "123 Organic Lane",
    },
    items,
    totalAmount,
    orderStatus,
    paymentStatus,
    stripeSessionId: sessionId,
    createdAt: now,
    updatedAt: now,
  });

  await db.collection("payments").insertOne({
    orderId,
    userId,
    stripeSessionId: sessionId,
    checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
    amount: totalAmount,
    amountCents: Math.round((totalAmount + Number.EPSILON) * 100),
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  return { orderId, userId, sessionId };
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

async function postVerifySession(body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/payments/verify-session`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();
  await ensurePaymentIndexes();

  const { publicKey, privateKey: priv } = await generateKeyPair("EdDSA");
  privateKey = priv;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "payments-verify-test-key";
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
  const insertResult = await db.collection("user").insertMany([
    {
      name: "Verify Customer",
      email: `${TEST_PREFIX}customer@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Verify Store Manager",
      email: `${TEST_PREFIX}manager@example.com`,
      role: "STORE_MANAGER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const [customerId, managerId] = Object.values(insertResult.insertedIds);
  createdUserIds.push(customerId, managerId);
  users.customer = customerId;
  users.manager = managerId;

  tokens.customer = await signToken(String(customerId));
  tokens.manager = await signToken(String(managerId));
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
    await db
      .collection("payments")
      .deleteMany({ orderId: { $in: createdOrderIds } });
  }
  if (createdUserIds.length > 0) {
    await db
      .collection("carts")
      .deleteMany({ userId: { $in: createdUserIds } });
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

test("route enforces authentication, CUSTOMER role, and input validation", async () => {
  const unauth = await postVerifySession({
    orderId: new ObjectId().toString(),
    sessionId: "cs_test_unauth",
  });
  assert.equal(unauth.status, 401);

  const forbidden = await postVerifySession(
    { orderId: new ObjectId().toString(), sessionId: "cs_test_forbidden" },
    tokens.manager
  );
  assert.equal(forbidden.status, 403);

  const missingSession = await postVerifySession(
    { orderId: new ObjectId().toString(), sessionId: "" },
    tokens.customer
  );
  assert.equal(missingSession.status, 400);
});

test("verifies a completed paid session, updates order & payment, and returns confirmation", async () => {
  const userId = users.customer;
  const purchasedProductId = new ObjectId();
  const { orderId, sessionId } = await seedOrderAndPayment({
    userId,
    totalAmount: 42.5,
    items: [
      {
        productId: purchasedProductId,
        name: "Organic Apples",
        price: 21.25,
        quantity: 2,
        subtotal: 42.5,
      },
    ],
  });
  await seedCart(userId, [{ productId: purchasedProductId, quantity: 2 }]);

  const stripe = makeStripe({
    retrieve: async (id) => {
      assert.equal(id, sessionId);
      return {
        id: sessionId,
        status: "complete",
        payment_status: "paid",
        currency: "usd",
        amount_total: 4250,
        client_reference_id: String(orderId),
        payment_intent: "pi_test_verify_001",
        metadata: {
          orderId: String(orderId),
          userId: String(userId),
        },
      };
    },
  });

  const result = await verifyCheckoutSession({
    userId: String(userId),
    orderId: String(orderId),
    sessionId,
    stripe,
  });

  assert.equal(String(result._id), String(orderId));
  assert.equal(result.paymentStatus, "PAID");
  assert.equal(result.orderStatus, "CONFIRMED");
  assert.equal(result.totalAmount, 42.5);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.alreadyProcessed, false);
  assert.ok(result.paidAt instanceof Date);

  const updatedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(updatedOrder.paymentStatus, "PAID");
  assert.equal(updatedOrder.orderStatus, "CONFIRMED");
  assert.equal(updatedOrder.stripeSessionId, sessionId);
  assert.equal(updatedOrder.stripePaymentIntentId, "pi_test_verify_001");
  assert.ok(updatedOrder.paidAt instanceof Date);

  const updatedPayment = await db
    .collection("payments")
    .findOne({ stripeSessionId: sessionId });
  assert.equal(updatedPayment.status, "SUCCEEDED");
  assert.equal(updatedPayment.stripePaymentIntentId, "pi_test_verify_001");
  assert.equal(updatedPayment.amount, 42.5);
  assert.equal(updatedPayment.amountCents, 4250);
  assert.equal(updatedPayment.currency, "usd");
  assert.ok(updatedPayment.paidAt instanceof Date);

  const cartAfter = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfter.items.length, 0);
});

test("rejects unpaid or incomplete checkout sessions without modifying order or payment", async () => {
  const userId = new ObjectId();
  const { orderId, sessionId } = await seedOrderAndPayment({
    userId,
    totalAmount: 30,
  });

  const unpaidStripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "unpaid",
      currency: "usd",
      amount_total: 3000,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  await assert.rejects(
    verifyCheckoutSession({
      userId: String(userId),
      orderId: String(orderId),
      sessionId,
      stripe: unpaidStripe,
    }),
    (err) => err.statusCode === 400
  );

  const incompleteStripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "open",
      payment_status: "unpaid",
      currency: "usd",
      amount_total: 3000,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  await assert.rejects(
    verifyCheckoutSession({
      userId: String(userId),
      orderId: String(orderId),
      sessionId,
      stripe: incompleteStripe,
    }),
    (err) => err.statusCode === 400
  );

  const orderAfter = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfter.paymentStatus, "UNPAID");
  assert.equal(orderAfter.orderStatus, "PENDING");
});

test("rejects invalid ownership on order or Stripe session metadata", async () => {
  const ownerId = new ObjectId();
  const otherUserId = new ObjectId();
  const { orderId, sessionId } = await seedOrderAndPayment({
    userId: ownerId,
    totalAmount: 20,
  });

  const stripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      currency: "usd",
      amount_total: 2000,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId), userId: String(otherUserId) },
    }),
  });

  // Different customer attempting to verify owner's order
  await assert.rejects(
    verifyCheckoutSession({
      userId: String(otherUserId),
      orderId: String(orderId),
      sessionId,
      stripe,
    }),
    (err) => err.statusCode === 403
  );

  // Owner attempting to verify a session whose metadata belongs to someone else
  await assert.rejects(
    verifyCheckoutSession({
      userId: String(ownerId),
      orderId: String(orderId),
      sessionId,
      stripe,
    }),
    (err) => err.statusCode === 403
  );

  const orderAfter = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfter.paymentStatus, "UNPAID");
});

test("rejects amount or currency mismatch without marking order paid", async () => {
  const userId = new ObjectId();
  const { orderId, sessionId } = await seedOrderAndPayment({
    userId,
    totalAmount: 50,
  });

  const wrongAmountStripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      currency: "usd",
      amount_total: 4900,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  await assert.rejects(
    verifyCheckoutSession({
      userId: String(userId),
      orderId: String(orderId),
      sessionId,
      stripe: wrongAmountStripe,
    }),
    (err) => err.statusCode === 400
  );

  const wrongCurrencyStripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      currency: "eur",
      amount_total: 5000,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  await assert.rejects(
    verifyCheckoutSession({
      userId: String(userId),
      orderId: String(orderId),
      sessionId,
      stripe: wrongCurrencyStripe,
    }),
    (err) => err.statusCode === 400
  );

  const orderAfter = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfter.paymentStatus, "UNPAID");
});

test("repeated verification is idempotent and clears only purchased cart items", async () => {
  const userId = users.customer;
  const purchasedItemA = new ObjectId();
  const modifiedItemB = new ObjectId();
  const addedItemC = new ObjectId();

  const { orderId, sessionId } = await seedOrderAndPayment({
    userId,
    totalAmount: 25,
    items: [
      {
        productId: purchasedItemA,
        name: "Spinach",
        price: 5,
        quantity: 2,
        subtotal: 10,
      },
      {
        productId: modifiedItemB,
        name: "Tomatoes",
        price: 5,
        quantity: 3,
        subtotal: 15,
      },
    ],
  });

  // Customer modified item B quantity (3 -> 5) and added item C after order creation
  await seedCart(userId, [
    { productId: purchasedItemA, quantity: 2 },
    { productId: modifiedItemB, quantity: 5 },
    { productId: addedItemC, quantity: 1 },
  ]);

  const stripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      currency: "usd",
      amount_total: 2500,
      client_reference_id: String(orderId),
      payment_intent: "pi_test_idempotent_001",
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  const first = await verifyCheckoutSession({
    userId: String(userId),
    orderId: String(orderId),
    sessionId,
    stripe,
  });
  assert.equal(first.alreadyProcessed, false);
  assert.equal(first.paymentStatus, "PAID");

  // Cart should retain modified item B (qty 5) and added item C (qty 1), removing only item A
  const cartAfterFirst = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfterFirst.items.length, 2);
  assert.deepEqual(
    cartAfterFirst.items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    })),
    [
      { productId: String(modifiedItemB), quantity: 5 },
      { productId: String(addedItemC), quantity: 1 },
    ]
  );

  // Customer adds purchasedItemA again after payment; second verification must not remove it
  await db
    .collection("carts")
    .updateOne(
      { userId },
      { $push: { items: { productId: purchasedItemA, quantity: 2 } } }
    );

  const second = await verifyCheckoutSession({
    userId: String(userId),
    orderId: String(orderId),
    sessionId,
    stripe,
  });
  assert.equal(second.alreadyProcessed, true);
  assert.equal(second.paymentStatus, "PAID");

  const paymentCount = await db
    .collection("payments")
    .countDocuments({ orderId });
  assert.equal(paymentCount, 1);

  const cartAfterSecond = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfterSecond.items.length, 3);
});

test("cart cleanup failure does not fail verification, retries on next verify, and stays idempotent", async () => {
  const userId = users.customer;
  const purchasedItem = new ObjectId();
  const modifiedItem = new ObjectId();
  const addedItem = new ObjectId();

  const { orderId, sessionId } = await seedOrderAndPayment({
    userId,
    totalAmount: 35,
    items: [
      {
        productId: purchasedItem,
        name: "Carrots",
        price: 5,
        quantity: 2,
        subtotal: 10,
      },
      {
        productId: modifiedItem,
        name: "Bananas",
        price: 5,
        quantity: 5,
        subtotal: 25,
      },
    ],
  });

  await seedCart(userId, [
    { productId: purchasedItem, quantity: 2 },
    { productId: modifiedItem, quantity: 7 },
    { productId: addedItem, quantity: 1 },
  ]);

  const stripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      currency: "usd",
      amount_total: 3500,
      client_reference_id: String(orderId),
      payment_intent: "pi_test_cleanup_retry_001",
      metadata: { orderId: String(orderId), userId: String(userId) },
    }),
  });

  const restoreDb = failCollectionMethodOnce({
    collectionName: "carts",
    methodName: "updateOne",
    error: new Error("Simulated transient cart cleanup failure"),
  });

  let first;
  try {
    first = await verifyCheckoutSession({
      userId: String(userId),
      orderId: String(orderId),
      sessionId,
      stripe,
    });
  } finally {
    restoreDb();
  }

  assert.equal(first.paymentStatus, "PAID");
  assert.equal(first.orderStatus, "CONFIRMED");
  assert.equal(first.alreadyProcessed, false);

  const orderAfterFirst = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfterFirst.paymentStatus, "PAID");
  assert.equal(orderAfterFirst.cartClearedAt, undefined);

  const cartAfterFirst = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfterFirst.items.length, 3);

  // Retry verification for the already-paid order: cleanup should succeed selectively
  const second = await verifyCheckoutSession({
    userId: String(userId),
    orderId: String(orderId),
    sessionId,
    stripe,
  });
  assert.equal(second.paymentStatus, "PAID");
  assert.equal(second.alreadyProcessed, true);

  const orderAfterSecond = await db
    .collection("orders")
    .findOne({ _id: orderId });
  assert.ok(orderAfterSecond.cartClearedAt instanceof Date);

  const cartAfterSecond = await db.collection("carts").findOne({ userId });
  assert.deepEqual(
    cartAfterSecond.items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    })),
    [
      { productId: String(modifiedItem), quantity: 7 },
      { productId: String(addedItem), quantity: 1 },
    ]
  );

  // Customer re-adds the purchased item after cleanup; third verification must not remove it
  await db
    .collection("carts")
    .updateOne(
      { userId },
      { $push: { items: { productId: purchasedItem, quantity: 2 } } }
    );

  const third = await verifyCheckoutSession({
    userId: String(userId),
    orderId: String(orderId),
    sessionId,
    stripe,
  });
  assert.equal(third.alreadyProcessed, true);

  const paymentCount = await db
    .collection("payments")
    .countDocuments({ orderId });
  assert.equal(paymentCount, 1);

  const cartAfterThird = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfterThird.items.length, 3);
});

test("rejects verification for orders with any cancelled store status without marking paid", async () => {
  const storeA = new ObjectId();
  const storeB = new ObjectId();
  const cases = [
    {
      label: "partially cancelled mixed-store order",
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
      storeStatuses: {
        [String(storeA)]: "CANCELLED",
        [String(storeB)]: "PENDING",
      },
    },
    {
      label: "fully cancelled order with stale paid session",
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
      storeStatuses: {
        [String(storeA)]: "CANCELLED",
        [String(storeB)]: "CANCELLED",
      },
    },
    {
      label: "already paid order with a cancelled store",
      orderStatus: "CONFIRMED",
      paymentStatus: "PAID",
      storeStatuses: {
        [String(storeA)]: "CANCELLED",
        [String(storeB)]: "CONFIRMED",
      },
      paidAt: new Date(),
    },
  ];

  for (const testCase of cases) {
    const userId = new ObjectId();
    const purchasedProductId = new ObjectId();
    const { orderId, sessionId } = await seedOrderAndPayment({
      userId,
      totalAmount: 42.5,
      items: [
        {
          productId: purchasedProductId,
          name: "Organic Apples",
          price: 21.25,
          quantity: 2,
          subtotal: 42.5,
        },
      ],
      orderStatus: testCase.orderStatus,
      paymentStatus: testCase.paymentStatus,
    });

    await db.collection("orders").updateOne(
      { _id: orderId },
      {
        $set: {
          storeStatuses: testCase.storeStatuses,
          ...(testCase.paidAt ? { paidAt: testCase.paidAt } : {}),
        },
      }
    );
    await seedCart(userId, [
      { productId: purchasedProductId, quantity: 2 },
    ]);

    const stripe = makeStripe({
      retrieve: async () => ({
        id: sessionId,
        status: "complete",
        payment_status: "paid",
        currency: "usd",
        amount_total: 4250,
        client_reference_id: String(orderId),
        payment_intent: "pi_test_cancelled_store",
        metadata: {
          orderId: String(orderId),
          userId: String(userId),
        },
      }),
    });

    await assert.rejects(
      () =>
        verifyCheckoutSession({
          userId: String(userId),
          orderId: String(orderId),
          sessionId,
          stripe,
        }),
      (error) => {
        assert.equal(error?.statusCode, 409, testCase.label);
        assert.match(error?.message, /cancelled/i, testCase.label);
        return true;
      }
    );

    const orderAfter = await db
      .collection("orders")
      .findOne({ _id: orderId });
    assert.equal(orderAfter?.orderStatus, testCase.orderStatus, testCase.label);
    assert.equal(
      orderAfter?.paymentStatus,
      testCase.paymentStatus,
      testCase.label
    );
    assert.deepEqual(
      orderAfter?.storeStatuses,
      testCase.storeStatuses,
      testCase.label
    );

    const paymentAfter = await db
      .collection("payments")
      .findOne({ orderId });
    assert.equal(paymentAfter?.status, "PENDING", testCase.label);
    assert.equal(
      paymentAfter?.stripePaymentIntentId,
      undefined,
      testCase.label
    );

    const cartAfter = await db.collection("carts").findOne({ userId });
    assert.equal(cartAfter?.items?.length, 1, testCase.label);
  }
});
