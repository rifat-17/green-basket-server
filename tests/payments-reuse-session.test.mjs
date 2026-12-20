import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { reuseExistingOpenSession } from "../src/modules/payments/payments.service.js";

const createdOrderIds = [];

async function seedPendingPayment() {
  const orderId = new ObjectId();
  const userId = new ObjectId();
  const sessionId = `cs_test_reuse_${new ObjectId()}`;
  const now = new Date();
  createdOrderIds.push(orderId);

  await db.collection("orders").insertOne({
    _id: orderId,
    userId,
    deliveryInfo: {
      customerName: "Reuse Session Test",
      contactNumber: "+15550102",
      address: "123 Organic Lane",
    },
    items: [],
    totalAmount: 42.5,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    stripeSessionId: sessionId,
    createdAt: now,
    updatedAt: now,
  });

  await db.collection("payments").insertOne({
    orderId,
    userId,
    stripeSessionId: sessionId,
    checkoutUrl: `https://checkout.stripe.com/pay/${sessionId}`,
    amount: 42.5,
    amountCents: 4250,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  return { orderId, userId, sessionId };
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

before(async () => {
  await connectToMongoDB();
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
    await db
      .collection("payments")
      .deleteMany({ orderId: { $in: createdOrderIds } });
  }

  await client.close();
});

test("reuses an existing open Stripe session without modifying payment or order", async () => {
  const { orderId, sessionId } = await seedPendingPayment();
  const paymentBefore = await db.collection("payments").findOne({ orderId });
  const orderBefore = await db.collection("orders").findOne({ _id: orderId });
  const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_open";
  let retrieveCalls = 0;

  const stripe = makeStripe({
    retrieve: async (id) => {
      retrieveCalls += 1;
      assert.equal(id, sessionId);
      return {
        id: sessionId,
        status: "open",
        url: checkoutUrl,
      };
    },
  });

  const result = await reuseExistingOpenSession({
    stripe,
    orderId,
    existingSessionId: sessionId,
  });

  assert.equal(retrieveCalls, 1);
  assert.deepEqual(result, { sessionId, checkoutUrl });
  assert.deepEqual(
    await db.collection("payments").findOne({ orderId }),
    paymentBefore
  );
  assert.deepEqual(
    await db.collection("orders").findOne({ _id: orderId }),
    orderBefore
  );
});

test("rethrows transient Stripe retrieval errors without modifying payment or order", async (t) => {
  const transientErrors = [
    [
      "network error",
      Object.assign(new Error("Connection error"), {
        type: "StripeConnectionError",
      }),
    ],
    [
      "timeout error",
      Object.assign(new Error("Request timed out"), {
        type: "StripeConnectionError",
        code: "ETIMEDOUT",
      }),
    ],
    [
      "rate limit 429",
      Object.assign(new Error("Too many requests"), {
        statusCode: 429,
        code: "rate_limit",
      }),
    ],
    [
      "server error 503",
      Object.assign(new Error("Stripe is unavailable"), {
        statusCode: 503,
      }),
    ],
    [
      "authentication 401",
      Object.assign(new Error("Invalid API Key"), {
        statusCode: 401,
        code: "api_key_invalid",
      }),
    ],
  ];

  for (const [label, stripeError] of transientErrors) {
    await t.test(label, async () => {
      const { orderId, sessionId } = await seedPendingPayment();
      const paymentBefore = await db
        .collection("payments")
        .findOne({ orderId });
      const orderBefore = await db
        .collection("orders")
        .findOne({ _id: orderId });

      const stripe = makeStripe({
        retrieve: async () => {
          throw stripeError;
        },
      });

      await assert.rejects(
        () =>
          reuseExistingOpenSession({
            stripe,
            orderId,
            existingSessionId: sessionId,
          }),
        (error) => {
          assert.equal(error, stripeError);
          return true;
        }
      );

      assert.deepEqual(
        await db.collection("payments").findOne({ orderId }),
        paymentBefore
      );
      assert.deepEqual(
        await db.collection("orders").findOne({ _id: orderId }),
        orderBefore
      );
    });
  }
});

test("marks payment EXPIRED when Stripe confirms the session is expired", async () => {
  const { orderId, sessionId } = await seedPendingPayment();
  const paymentBefore = await db.collection("payments").findOne({ orderId });
  const orderBefore = await db.collection("orders").findOne({ _id: orderId });

  const stripe = makeStripe({
    retrieve: async () => ({
      id: sessionId,
      status: "expired",
    }),
  });

  const result = await reuseExistingOpenSession({
    stripe,
    orderId,
    existingSessionId: sessionId,
  });

  assert.equal(result, null);

  const paymentAfter = await db.collection("payments").findOne({ orderId });
  assert.equal(paymentBefore?.status, "PENDING");
  assert.equal(paymentAfter?.status, "EXPIRED");
  assert.ok(paymentAfter?.updatedAt instanceof Date);
  assert.deepEqual(
    await db.collection("orders").findOne({ _id: orderId }),
    orderBefore
  );
});

test("marks payment EXPIRED when Stripe reports resource_missing or HTTP 404", async (t) => {
  const missingSessionErrors = [
    [
      "resource_missing code",
      Object.assign(new Error("No such checkout.session"), {
        code: "resource_missing",
        statusCode: 404,
      }),
    ],
    [
      "resource_missing without HTTP status",
      Object.assign(new Error("No such checkout.session"), {
        code: "resource_missing",
      }),
    ],
    [
      "HTTP 404 without Stripe code",
      Object.assign(new Error("Not found"), {
        statusCode: 404,
      }),
    ],
  ];

  for (const [label, stripeError] of missingSessionErrors) {
    await t.test(label, async () => {
      const { orderId, sessionId } = await seedPendingPayment();
      const orderBefore = await db
        .collection("orders")
        .findOne({ _id: orderId });

      const stripe = makeStripe({
        retrieve: async () => {
          throw stripeError;
        },
      });

      const result = await reuseExistingOpenSession({
        stripe,
        orderId,
        existingSessionId: sessionId,
      });

      assert.equal(result, null);

      const paymentAfter = await db
        .collection("payments")
        .findOne({ orderId });
      assert.equal(paymentAfter?.status, "EXPIRED");
      assert.deepEqual(
        await db.collection("orders").findOne({ _id: orderId }),
        orderBefore
      );
    });
  }
});
