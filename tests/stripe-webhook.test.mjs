import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { ObjectId } from "mongodb";
import Stripe from "stripe";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensureTransactionIndexes } from "../src/modules/transactions/transactions.model.js";

const TEST_WEBHOOK_SECRET = "whsec_test_greenbasket_webhook_secret";
const TEST_STRIPE_SECRET = "sk_test_greenbasket_mock_secret";

const originalEnv = {
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
};

let apiServer;
let apiBaseUrl;
let stripeHelper;

const createdOrderIds = [];
const createdUserIds = [];
const createdSessionIds = [];

function makeSessionPayload({
  sessionId,
  orderId,
  userId,
  amountTotal = 4250,
  currency = "usd",
  paymentStatus = "paid",
  paymentIntent = "pi_test_123456",
}) {
  return {
    id: sessionId,
    object: "checkout.session",
    amount_total: amountTotal,
    currency,
    payment_status: paymentStatus,
    payment_intent: paymentIntent,
    client_reference_id: String(orderId),
    metadata: {
      orderId: String(orderId),
      userId: String(userId),
    },
  };
}

function makeWebhookEvent({ id, type, session }) {
  return {
    id,
    object: "event",
    type,
    data: {
      object: session,
    },
  };
}

async function postWebhook(rawBody, signature) {
  const headers = {
    "Content-Type": "application/json",
  };
  if (signature !== undefined) {
    headers["stripe-signature"] = signature;
  }

  const response = await fetch(`${apiBaseUrl}/api/v1/payments/webhook`, {
    method: "POST",
    headers,
    body: rawBody,
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function seedOrderAndCart({
  totalAmount = 42.5,
  sessionId = `cs_test_${new ObjectId()}`,
} = {}) {
  const now = new Date();
  const userId = new ObjectId();
  const orderId = new ObjectId();

  createdUserIds.push(userId);
  createdOrderIds.push(orderId);
  createdSessionIds.push(sessionId);

  await db.collection("orders").insertOne({
    _id: orderId,
    userId,
    deliveryInfo: {
      customerName: "Webhook Test Customer",
      contactNumber: "+15550101",
      address: "123 Organic Lane",
    },
    items: [
      {
        productId: new ObjectId(),
        name: "Organic Kale",
        price: totalAmount,
        quantity: 1,
        subtotal: totalAmount,
      },
    ],
    totalAmount,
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
    amount: totalAmount,
    amountCents: Math.round(totalAmount * 100),
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  });

  await db.collection("carts").insertOne({
    userId,
    items: [{ productId: new ObjectId(), quantity: 2 }],
    createdAt: now,
    updatedAt: now,
  });

  return { userId, orderId, sessionId };
}

before(async () => {
  process.env.STRIPE_SECRET_KEY = TEST_STRIPE_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

  stripeHelper = new Stripe(TEST_STRIPE_SECRET);

  await connectToMongoDB();
  await ensureTransactionIndexes();

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve));
  }

  if (createdOrderIds.length > 0) {
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
    await db.collection("payments").deleteMany({ orderId: { $in: createdOrderIds } });
    await db
      .collection("transactions")
      .deleteMany({ orderId: { $in: createdOrderIds } });
  }

  if (createdUserIds.length > 0) {
    await db.collection("carts").deleteMany({ userId: { $in: createdUserIds } });
  }

  process.env.STRIPE_SECRET_KEY = originalEnv.STRIPE_SECRET_KEY;
  process.env.STRIPE_WEBHOOK_SECRET = originalEnv.STRIPE_WEBHOOK_SECRET;

  await client.close();
});

test("1 & 2. valid successful payment updates order/payment to PAID and clears customer cart", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 42.5,
  });

  const event = makeWebhookEvent({
    id: `evt_success_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 4250,
      currency: "usd",
      paymentStatus: "paid",
      paymentIntent: "pi_test_success_001",
    }),
  });

  const rawBody = JSON.stringify(event);
  const signature = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawBody,
    secret: TEST_WEBHOOK_SECRET,
  });

  const { status, payload } = await postWebhook(rawBody, signature);
  assert.equal(status, 200);
  assert.equal(payload?.success, true);
  assert.equal(payload?.data?.alreadyProcessed, false);

  const updatedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(updatedOrder?.paymentStatus, "PAID");
  assert.equal(updatedOrder?.orderStatus, "CONFIRMED");
  assert.equal(updatedOrder?.stripePaymentIntentId, "pi_test_success_001");
  assert.ok(updatedOrder?.paidAt instanceof Date);

  const updatedPayment = await db
    .collection("payments")
    .findOne({ stripeSessionId: sessionId });
  assert.equal(updatedPayment?.status, "SUCCEEDED");
  assert.equal(updatedPayment?.stripePaymentIntentId, "pi_test_success_001");

  const transaction = await db
    .collection("transactions")
    .findOne({ stripeSessionId: sessionId });
  assert.equal(transaction?.status, "SUCCEEDED");
  assert.equal(transaction?.amountCents, 4250);

  const cart = await db.collection("carts").findOne({ userId });
  assert.deepEqual(cart?.items, []);
});

test("3. duplicate webhook delivery does not create duplicate transactions or clear cart again", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 25,
  });

  const event = makeWebhookEvent({
    id: `evt_dup_1_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 2500,
      currency: "usd",
      paymentStatus: "paid",
      paymentIntent: "pi_test_dup_001",
    }),
  });

  const rawBody1 = JSON.stringify(event);
  const sig1 = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawBody1,
    secret: TEST_WEBHOOK_SECRET,
  });

  const firstRes = await postWebhook(rawBody1, sig1);
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.payload?.data?.alreadyProcessed, false);

  // Customer adds a new item to cart after the first order was paid
  const newItem = { productId: new ObjectId(), quantity: 1 };
  await db
    .collection("carts")
    .updateOne({ userId }, { $set: { items: [newItem] } });

  // Duplicate webhook delivery arrives
  const duplicateEvent = makeWebhookEvent({
    id: `evt_dup_2_${new ObjectId()}`,
    type: "checkout.session.async_payment_succeeded",
    session: event.data.object,
  });
  const rawBody2 = JSON.stringify(duplicateEvent);
  const sig2 = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawBody2,
    secret: TEST_WEBHOOK_SECRET,
  });

  const secondRes = await postWebhook(rawBody2, sig2);
  assert.equal(secondRes.status, 200);
  assert.equal(secondRes.payload?.data?.alreadyProcessed, true);

  const txCount = await db
    .collection("transactions")
    .countDocuments({ stripeSessionId: sessionId });
  assert.equal(txCount, 1);

  const cartAfterDuplicate = await db.collection("carts").findOne({ userId });
  assert.equal(cartAfterDuplicate?.items?.length, 1);
  assert.equal(
    String(cartAfterDuplicate.items[0].productId),
    String(newItem.productId)
  );
});

test("4. invalid Stripe signature is rejected with 400", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart();

  const event = makeWebhookEvent({
    id: `evt_bad_sig_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 4250,
    }),
  });

  const rawBody = JSON.stringify(event);
  const { status } = await postWebhook(rawBody, "t=12345,v1=invalid_signature");
  assert.equal(status, 400);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "UNPAID");
  assert.equal(order?.orderStatus, "PENDING");
});

test("5. unpaid Checkout Session does not confirm an order or clear cart", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 30,
  });

  const event = makeWebhookEvent({
    id: `evt_unpaid_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 3000,
      paymentStatus: "unpaid",
    }),
  });

  const rawBody = JSON.stringify(event);
  const signature = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawBody,
    secret: TEST_WEBHOOK_SECRET,
  });

  const { status, payload } = await postWebhook(rawBody, signature);
  assert.equal(status, 200);
  assert.equal(payload?.data?.status, "awaiting_payment");

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "UNPAID");
  assert.equal(order?.orderStatus, "PENDING");

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart?.items?.length, 1);
});

test("6. incorrect amount or currency does not confirm payment", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 50,
  });

  // Wrong amount (1000 cents instead of 5000 cents)
  const wrongAmountEvent = makeWebhookEvent({
    id: `evt_wrong_amt_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 1000,
      currency: "usd",
      paymentStatus: "paid",
    }),
  });

  const rawAmountBody = JSON.stringify(wrongAmountEvent);
  const sigAmount = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawAmountBody,
    secret: TEST_WEBHOOK_SECRET,
  });

  const amountRes = await postWebhook(rawAmountBody, sigAmount);
  assert.equal(amountRes.status, 400);

  // Wrong currency ("eur" instead of "usd")
  const wrongCurrencyEvent = makeWebhookEvent({
    id: `evt_wrong_cur_${new ObjectId()}`,
    type: "checkout.session.completed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 5000,
      currency: "eur",
      paymentStatus: "paid",
    }),
  });

  const rawCurrencyBody = JSON.stringify(wrongCurrencyEvent);
  const sigCurrency = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawCurrencyBody,
    secret: TEST_WEBHOOK_SECRET,
  });

  const currencyRes = await postWebhook(rawCurrencyBody, sigCurrency);
  assert.equal(currencyRes.status, 400);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "UNPAID");
  assert.equal(order?.orderStatus, "PENDING");

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart?.items?.length, 1);
});

test("7. failed asynchronous payment remains UNPAID and records FAILED status", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 19.99,
  });

  const event = makeWebhookEvent({
    id: `evt_failed_${new ObjectId()}`,
    type: "checkout.session.async_payment_failed",
    session: makeSessionPayload({
      sessionId,
      orderId,
      userId,
      amountTotal: 1999,
      currency: "usd",
      paymentStatus: "unpaid",
      paymentIntent: "pi_test_failed_001",
    }),
  });

  const rawBody = JSON.stringify(event);
  const signature = stripeHelper.webhooks.generateTestHeaderString({
    payload: rawBody,
    secret: TEST_WEBHOOK_SECRET,
  });

  const { status } = await postWebhook(rawBody, signature);
  assert.equal(status, 200);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "UNPAID");
  assert.equal(order?.orderStatus, "PENDING");

  const payment = await db
    .collection("payments")
    .findOne({ stripeSessionId: sessionId });
  assert.equal(payment?.status, "FAILED");

  const transaction = await db
    .collection("transactions")
    .findOne({ stripeSessionId: sessionId });
  assert.equal(transaction?.status, "FAILED");
  assert.equal(transaction?.paidAt, null);

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart?.items?.length, 1);
});

test("8. two different successful sessions for one order produce one SUCCEEDED transaction", async () => {
  const { userId, orderId, sessionId: firstSessionId } = await seedOrderAndCart({
    totalAmount: 64,
  });
  const secondSessionId = `cs_test_${new ObjectId()}`;
  createdSessionIds.push(secondSessionId);

  const firstEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_first_session_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId: firstSessionId,
        orderId,
        userId,
        amountTotal: 6400,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_first_session_001",
      }),
    })
  );
  const firstSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: firstEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const firstRes = await postWebhook(firstEventRaw, firstSignature);
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.payload?.data?.alreadyProcessed, false);

  const orderAfterFirst = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfterFirst?.paymentStatus, "PAID");
  assert.equal(orderAfterFirst?.stripeSessionId, firstSessionId);

  const secondEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_second_session_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId: secondSessionId,
        orderId,
        userId,
        amountTotal: 6400,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_second_session_001",
      }),
    })
  );
  const secondSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: secondEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const secondRes = await postWebhook(secondEventRaw, secondSignature);
  assert.equal(secondRes.status, 200);
  assert.equal(secondRes.payload?.data?.alreadyProcessed, true);

  const succeededTransactions = await db
    .collection("transactions")
    .find({ orderId, status: "SUCCEEDED" })
    .toArray();
  assert.equal(succeededTransactions.length, 1);
  assert.equal(succeededTransactions[0]?.stripeSessionId, firstSessionId);

  const orderAfterSecond = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfterSecond?.stripeSessionId, firstSessionId);
  assert.deepEqual(orderAfterSecond?.paidAt, orderAfterFirst?.paidAt);
});

test("9. already-PAID order with no transaction gets its transaction on webhook retry", async () => {
  const { userId, orderId, sessionId } = await seedOrderAndCart({
    totalAmount: 12.5,
  });
  const paidAt = new Date(Date.now() - 60_000);

  await db.collection("orders").updateOne(
    { _id: orderId },
    {
      $set: {
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        paidAt,
      },
    }
  );

  assert.equal(
    await db.collection("transactions").countDocuments({ orderId }),
    0
  );

  const eventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_crash_recovery_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId,
        orderId,
        userId,
        amountTotal: 1250,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_crash_recovery_001",
      }),
    })
  );
  const signature = stripeHelper.webhooks.generateTestHeaderString({
    payload: eventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const res = await postWebhook(eventRaw, signature);
  assert.equal(res.status, 200);
  assert.equal(res.payload?.data?.alreadyProcessed, true);

  const transactions = await db
    .collection("transactions")
    .find({ orderId, status: "SUCCEEDED" })
    .toArray();
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0]?.stripeSessionId, sessionId);
  assert.equal(transactions[0]?.paidAt?.getTime(), paidAt.getTime());

  const transactionBeforeRetry = transactions[0];

  const retrySignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: eventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });
  const retryRes = await postWebhook(eventRaw, retrySignature);
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.payload?.data?.alreadyProcessed, true);

  const transactionsAfterRetry = await db
    .collection("transactions")
    .find({ orderId, status: "SUCCEEDED" })
    .toArray();
  assert.equal(transactionsAfterRetry.length, 1);
  assert.deepEqual(transactionsAfterRetry[0], transactionBeforeRetry);
});

test("10. FAILED transaction followed by successful retry creates both records", async () => {
  const { userId, orderId, sessionId: failedSessionId } = await seedOrderAndCart({
    totalAmount: 20,
  });
  const successSessionId = `cs_test_${new ObjectId()}`;
  createdSessionIds.push(successSessionId);

  const failedEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_failed_before_retry_${new ObjectId()}`,
      type: "checkout.session.async_payment_failed",
      session: makeSessionPayload({
        sessionId: failedSessionId,
        orderId,
        userId,
        amountTotal: 2000,
        currency: "usd",
        paymentStatus: "unpaid",
        paymentIntent: "pi_test_failed_before_retry_001",
      }),
    })
  );
  const failedSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: failedEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const failedRes = await postWebhook(failedEventRaw, failedSignature);
  assert.equal(failedRes.status, 200);

  const orderAfterFailure = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfterFailure?.paymentStatus, "UNPAID");
  assert.equal(orderAfterFailure?.orderStatus, "PENDING");

  const successEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_success_after_failure_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId: successSessionId,
        orderId,
        userId,
        amountTotal: 2000,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_success_after_failure_001",
      }),
    })
  );
  const successSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: successEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const successRes = await postWebhook(successEventRaw, successSignature);
  assert.equal(successRes.status, 200);
  assert.equal(successRes.payload?.data?.alreadyProcessed, false);

  const transactions = await db
    .collection("transactions")
    .find({ orderId })
    .toArray();
  assert.equal(transactions.length, 2);

  const failedTransaction = transactions.find(
    (transaction) => transaction.stripeSessionId === failedSessionId
  );
  const succeededTransaction = transactions.find(
    (transaction) => transaction.stripeSessionId === successSessionId
  );

  assert.equal(failedTransaction?.status, "FAILED");
  assert.equal(failedTransaction?.paidAt, null);
  assert.equal(succeededTransaction?.status, "SUCCEEDED");

  const orderAfterSuccess = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(orderAfterSuccess?.paymentStatus, "PAID");
  assert.equal(orderAfterSuccess?.orderStatus, "CONFIRMED");
});

test("11. concurrent successful webhook deliveries produce one SUCCEEDED transaction", async () => {
  const { userId, orderId, sessionId: firstSessionId } = await seedOrderAndCart({
    totalAmount: 33.33,
  });
  const secondSessionId = `cs_test_${new ObjectId()}`;
  createdSessionIds.push(secondSessionId);

  const firstEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_concurrent_first_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId: firstSessionId,
        orderId,
        userId,
        amountTotal: 3333,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_concurrent_first_001",
      }),
    })
  );
  const secondEventRaw = JSON.stringify(
    makeWebhookEvent({
      id: `evt_concurrent_second_${new ObjectId()}`,
      type: "checkout.session.completed",
      session: makeSessionPayload({
        sessionId: secondSessionId,
        orderId,
        userId,
        amountTotal: 3333,
        currency: "usd",
        paymentStatus: "paid",
        paymentIntent: "pi_test_concurrent_second_001",
      }),
    })
  );

  const firstSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: firstEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });
  const secondSignature = stripeHelper.webhooks.generateTestHeaderString({
    payload: secondEventRaw,
    secret: TEST_WEBHOOK_SECRET,
  });

  const [firstRes, secondRes] = await Promise.all([
    postWebhook(firstEventRaw, firstSignature),
    postWebhook(secondEventRaw, secondSignature),
  ]);

  assert.equal(firstRes.status, 200);
  assert.equal(secondRes.status, 200);

  const succeededCount = await db
    .collection("transactions")
    .countDocuments({ orderId, status: "SUCCEEDED" });
  assert.equal(succeededCount, 1);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "PAID");
  assert.equal(order?.orderStatus, "CONFIRMED");
});
