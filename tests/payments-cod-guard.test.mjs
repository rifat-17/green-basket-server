import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensurePaymentIndexes } from "../src/modules/payments/payments.model.js";
import {
  createCheckoutSession,
  verifyCheckoutSession,
} from "../src/modules/payments/payments.service.js";

const createdOrderIds = [];

function buildOrder({
  userId,
  paymentMethod,
  orderStatus = "PENDING",
  paymentStatus = "UNPAID",
  stripeSessionId,
}) {
  const now = new Date();
  const order = {
    userId,
    deliveryInfo: {
      customerName: "COD Guard Test",
      contactNumber: "+15550123",
      address: "123 Organic Lane",
    },
    items: [],
    totalAmount: 42.5,
    orderStatus,
    paymentStatus,
    createdAt: now,
    updatedAt: now,
  };

  if (paymentMethod !== undefined) {
    order.paymentMethod = paymentMethod;
  }
  if (stripeSessionId !== undefined) {
    order.stripeSessionId = stripeSessionId;
  }

  return order;
}

async function seedOrder(options) {
  const orderId = new ObjectId();
  const userId = new ObjectId();
  createdOrderIds.push(orderId);

  await db
    .collection("orders")
    .insertOne({ _id: orderId, ...buildOrder({ userId, ...options }) });

  return { orderId, userId };
}

function makeForbiddenStripe({ create, retrieve } = {}) {
  return {
    checkout: {
      sessions: {
        create:
          create ??
          (async () => {
            throw new Error("Stripe create should not be called");
          }),
        retrieve:
          retrieve ??
          (async () => {
            throw new Error("Stripe retrieve should not be called");
          }),
      },
    },
  };
}

before(async () => {
  await connectToMongoDB();
  await ensurePaymentIndexes();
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
  await client.close();
});

test("rejects CASH_ON_DELIVERY orders in createCheckoutSession without calling Stripe", async () => {
  const { orderId, userId } = await seedOrder({
    paymentMethod: "CASH_ON_DELIVERY",
  });

  await assert.rejects(
    createCheckoutSession({
      userId,
      orderId: String(orderId),
      stripe: makeForbiddenStripe(),
    }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /cash on delivery/i);
      return true;
    }
  );

  const paymentCount = await db
    .collection("payments")
    .countDocuments({ orderId });
  assert.equal(paymentCount, 0);
});

test("rejects CASH_ON_DELIVERY orders in verifyCheckoutSession without calling Stripe", async () => {
  const { orderId, userId } = await seedOrder({
    paymentMethod: "CASH_ON_DELIVERY",
    orderStatus: "CONFIRMED",
  });

  await assert.rejects(
    verifyCheckoutSession({
      userId,
      orderId: String(orderId),
      sessionId: `cs_test_cod_${new ObjectId()}`,
      stripe: makeForbiddenStripe(),
    }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /cash on delivery/i);
      return true;
    }
  );

  const paymentCount = await db
    .collection("payments")
    .countDocuments({ orderId });
  assert.equal(paymentCount, 0);

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.orderStatus, "CONFIRMED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");
});

test("treats legacy orders without paymentMethod as Stripe in createCheckoutSession", async () => {
  const { orderId, userId } = await seedOrder({});
  const sessionId = `cs_test_legacy_create_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe: makeForbiddenStripe({
      create: async () => ({ id: sessionId, url: checkoutUrl }),
    }),
  });

  assert.deepEqual(result, { sessionId, checkoutUrl });

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder.stripeSessionId, sessionId);
});

test("treats legacy orders without paymentMethod as Stripe in verifyCheckoutSession", async () => {
  const sessionId = `cs_test_legacy_verify_${new ObjectId()}`;
  const { orderId, userId } = await seedOrder({
    stripeSessionId: sessionId,
  });

  const result = await verifyCheckoutSession({
    userId,
    orderId: String(orderId),
    sessionId,
    stripe: makeForbiddenStripe({
      retrieve: async () => ({
        id: sessionId,
        metadata: {
          orderId: String(orderId),
          userId: String(userId),
        },
        client_reference_id: String(orderId),
        status: "complete",
        payment_status: "paid",
        currency: "usd",
        amount_total: 4250,
        payment_intent: "pi_test_legacy_verify",
      }),
    }),
  });

  assert.equal(result.orderStatus, "CONFIRMED");
  assert.equal(result.paymentStatus, "PAID");
  assert.equal(result.alreadyProcessed, false);
});
