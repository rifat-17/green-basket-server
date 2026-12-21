import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensurePaymentIndexes } from "../src/modules/payments/payments.model.js";
import { createCheckoutSession } from "../src/modules/payments/payments.service.js";

const createdOrderIds = [];

async function seedOrder(totalAmount = 42.5) {
  const orderId = new ObjectId();
  const userId = new ObjectId();
  const now = new Date();
  createdOrderIds.push(orderId);

  await db.collection("orders").insertOne({
    _id: orderId,
    userId,
    deliveryInfo: {
      customerName: "Checkout Claim Test",
      contactNumber: "+15550103",
      address: "123 Organic Lane",
    },
    items: [],
    totalAmount,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
  });

  return { orderId, userId };
}

async function seedPendingPayment({
  orderId,
  userId,
  stripeSessionId,
  checkoutUrl,
  amount = 42.5,
}) {
  const now = new Date();
  const payment = {
    orderId,
    userId,
    amount,
    amountCents: Math.round(amount * 100),
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  };

  if (stripeSessionId) {
    payment.stripeSessionId = stripeSessionId;
  }

  if (checkoutUrl) {
    payment.checkoutUrl = checkoutUrl;
  }

  const result = await db.collection("payments").insertOne(payment);
  return { ...payment, _id: result.insertedId };
}

function makeStripe({
  create = async () => {
    throw new Error("Stripe create should not be called");
  },
  retrieve = async () => {
    throw new Error("Stripe retrieve should not be called");
  },
  expire = async () => {
    throw new Error("Stripe expire should not be called");
  },
} = {}) {
  return {
    checkout: {
      sessions: {
        create,
        retrieve,
        expire,
      },
    },
  };
}

function failCollectionMethodOnce({ collectionName, methodName, error }) {
  const originalDbCollection = db.collection;
  let remaining = 1;

  db.collection = function patchedCollection(name, ...args) {
    const collection = originalDbCollection.call(this, name, ...args);

    if (name !== collectionName) {
      return collection;
    }

    return new Proxy(collection, {
      get(target, property) {
        if (property === methodName && remaining > 0) {
          return async () => {
            remaining -= 1;
            throw error;
          };
        }

        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  return {
    restore() {
      db.collection = originalDbCollection;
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
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
  }

  await client.close();
});

test("inserts a PENDING claim before Stripe and persists the created session", async () => {
  const { orderId, userId } = await seedOrder(42.5);
  const sessionId = `cs_test_claim_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

  let claimAtStripeCreate;
  let capturedParams;
  let capturedOptions;

  const stripe = makeStripe({
    create: async (params, options) => {
      capturedParams = params;
      capturedOptions = options;
      claimAtStripeCreate = await db
        .collection("payments")
        .findOne({ orderId });

      return { id: sessionId, url: checkoutUrl };
    },
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.ok(claimAtStripeCreate);
  assert.equal(claimAtStripeCreate.status, "PENDING");
  assert.equal(claimAtStripeCreate.amountCents, 4250);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      claimAtStripeCreate,
      "stripeSessionId"
    ),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(claimAtStripeCreate, "checkoutUrl"),
    false
  );

  assert.equal(
    capturedOptions?.idempotencyKey,
    `checkout-session:${claimAtStripeCreate._id}`
  );
  assert.equal(capturedParams?.mode, "payment");
  assert.equal(capturedParams?.client_reference_id, String(orderId));
  assert.equal(capturedParams?.line_items?.[0]?.price_data?.currency, "usd");
  assert.equal(
    capturedParams?.line_items?.[0]?.price_data?.unit_amount,
    4250
  );
  assert.deepEqual(capturedParams?.metadata, {
    orderId: String(orderId),
    userId: String(userId),
  });
  assert.match(
    capturedParams?.success_url,
    new RegExp(`orderId=${String(orderId)}`)
  );
  assert.match(
    capturedParams?.cancel_url,
    new RegExp(`orderId=${String(orderId)}`)
  );

  assert.deepEqual(result, { sessionId, checkoutUrl });

  const savedPayment = await db.collection("payments").findOne({ orderId });
  assert.equal(String(savedPayment?._id), String(claimAtStripeCreate._id));
  assert.equal(savedPayment?.stripeSessionId, sessionId);
  assert.equal(savedPayment?.checkoutUrl, checkoutUrl);
  assert.equal(savedPayment?.status, "PENDING");
  assert.equal(
    await db.collection("payments").countDocuments({ orderId }),
    1
  );

  const savedOrder = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(savedOrder?.stripeSessionId, sessionId);
});

test("recovers an existing PENDING claim without a session and persists the session", async () => {
  const { orderId, userId } = await seedOrder();
  const existingClaim = await seedPendingPayment({ orderId, userId });
  const sessionId = `cs_test_recovered_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

  let createCalls = 0;
  const stripe = makeStripe({
    create: async () => {
      createCalls += 1;
      return { id: sessionId, url: checkoutUrl };
    },
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.equal(createCalls, 1);
  assert.deepEqual(result, { sessionId, checkoutUrl });

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(String(payments[0]?._id), String(existingClaim._id));
  assert.equal(payments[0]?.status, "PENDING");
  assert.equal(payments[0]?.stripeSessionId, sessionId);
  assert.equal(payments[0]?.checkoutUrl, checkoutUrl);
});

test("uses the existing claim's idempotency key when recovering a session", async () => {
  const { orderId, userId } = await seedOrder(64);
  const existingClaim = await seedPendingPayment({
    orderId,
    userId,
    amount: 64,
  });
  const sessionId = `cs_test_key_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

  let capturedParams;
  let capturedOptions;
  const stripe = makeStripe({
    create: async (params, options) => {
      capturedParams = params;
      capturedOptions = options;
      return { id: sessionId, url: checkoutUrl };
    },
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.equal(
    capturedOptions?.idempotencyKey,
    `checkout-session:${existingClaim._id}`
  );
  assert.equal(capturedParams?.mode, "payment");
  assert.equal(capturedParams?.client_reference_id, String(orderId));
  assert.equal(
    capturedParams?.line_items?.[0]?.price_data?.unit_amount,
    6400
  );
  assert.deepEqual(capturedParams?.metadata, {
    orderId: String(orderId),
    userId: String(userId),
  });
  assert.match(
    capturedParams?.success_url,
    new RegExp(`orderId=${String(orderId)}`)
  );
  assert.match(
    capturedParams?.cancel_url,
    new RegExp(`orderId=${String(orderId)}`)
  );
  assert.deepEqual(result, { sessionId, checkoutUrl });
});

test("returns 409 while recovery Stripe request is in progress without creating another claim", async () => {
  const { orderId, userId } = await seedOrder();
  const existingClaim = await seedPendingPayment({ orderId, userId });
  const sessionId = `cs_test_concurrent_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

  let createCalls = 0;
  let activeKey = null;
  let releaseFirstCreate;
  let markFirstCreateStarted;
  const createGate = new Promise((resolve) => {
    releaseFirstCreate = resolve;
  });
  const firstCreateStarted = new Promise((resolve) => {
    markFirstCreateStarted = resolve;
  });

  const stripe = makeStripe({
    create: async (params, options) => {
      createCalls += 1;

      if (activeKey === options?.idempotencyKey) {
        throw Object.assign(
          new Error(
            "There is currently another in-progress request using this Idempotency Key"
          ),
          {
            type: "StripeIdempotencyError",
            statusCode: 409,
          }
        );
      }

      activeKey = options?.idempotencyKey;
      markFirstCreateStarted();
      await createGate;
      activeKey = null;
      return { id: sessionId, url: checkoutUrl };
    },
  });

  const firstRecovery = createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  await firstCreateStarted;

  const secondRecovery = createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  await assert.rejects(secondRecovery, (error) => {
    assert.equal(error?.statusCode, 409);
    assert.match(error?.message, /retry/i);
    return true;
  });

  assert.equal(createCalls, 2);
  assert.equal(
    await db.collection("payments").countDocuments({ orderId }),
    1
  );

  const paymentsBeforeRelease = await db
    .collection("payments")
    .find({ orderId })
    .toArray();
  assert.equal(String(paymentsBeforeRelease[0]?._id), String(existingClaim._id));
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      paymentsBeforeRelease[0],
      "stripeSessionId"
    ),
    false
  );

  releaseFirstCreate();
  const result = await firstRecovery;
  assert.deepEqual(result, { sessionId, checkoutUrl });
  assert.equal(createCalls, 2);

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(String(payments[0]?._id), String(existingClaim._id));
  assert.equal(payments[0]?.stripeSessionId, sessionId);
  assert.equal(payments[0]?.checkoutUrl, checkoutUrl);
});

test("recovered session repairs the order's stripeSessionId", async () => {
  const { orderId, userId } = await seedOrder();
  const staleSessionId = `cs_test_stale_${new ObjectId()}`;
  await db
    .collection("orders")
    .updateOne({ _id: orderId }, { $set: { stripeSessionId: staleSessionId } });

  const existingClaim = await seedPendingPayment({ orderId, userId });
  const recoveredSessionId = `cs_test_repair_${new ObjectId()}`;
  const recoveredUrl = `https://checkout.stripe.com/c/pay/${recoveredSessionId}`;

  let retrieveCalls = 0;
  const stripe = makeStripe({
    retrieve: async (id) => {
      retrieveCalls += 1;
      assert.equal(id, staleSessionId);
      throw Object.assign(new Error("No such checkout.session"), {
        code: "resource_missing",
        statusCode: 404,
      });
    },
    create: async () => ({ id: recoveredSessionId, url: recoveredUrl }),
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.equal(retrieveCalls, 1);
  assert.deepEqual(result, {
    sessionId: recoveredSessionId,
    checkoutUrl: recoveredUrl,
  });

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.stripeSessionId, recoveredSessionId);

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(String(payments[0]?._id), String(existingClaim._id));
  assert.equal(payments[0]?.stripeSessionId, recoveredSessionId);
});

test("reuses an existing open session and repairs a missing order session ID", async () => {
  const { orderId, userId } = await seedOrder();
  const existingSessionId = `cs_test_open_${new ObjectId()}`;
  const existingUrl = `https://checkout.stripe.com/c/pay/${existingSessionId}`;

  await seedPendingPayment({
    orderId,
    userId,
    stripeSessionId: existingSessionId,
    checkoutUrl: existingUrl,
  });

  let createCalls = 0;
  let retrieveCalls = 0;
  const stripe = makeStripe({
    retrieve: async (id) => {
      retrieveCalls += 1;
      assert.equal(id, existingSessionId);
      return { id: existingSessionId, status: "open", url: existingUrl };
    },
    create: async () => {
      createCalls += 1;
      throw new Error("create should not be called");
    },
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.deepEqual(result, {
    sessionId: existingSessionId,
    checkoutUrl: existingUrl,
  });
  assert.equal(retrieveCalls, 1);
  assert.equal(createCalls, 0);
  assert.equal(
    await db.collection("payments").countDocuments({ orderId }),
    1
  );

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.stripeSessionId, existingSessionId);
});

test("a PAID order does not receive or return an open checkout session", async () => {
  const { orderId, userId } = await seedOrder();
  const openSessionId = `cs_test_open_paid_race_${new ObjectId()}`;
  const openUrl = `https://checkout.stripe.com/c/pay/${openSessionId}`;
  const paidSessionId = `cs_test_already_paid_${new ObjectId()}`;

  await seedPendingPayment({
    orderId,
    userId,
    stripeSessionId: openSessionId,
    checkoutUrl: openUrl,
  });

  const expireCalls = [];
  const stripe = makeStripe({
    retrieve: async (id) => {
      assert.equal(id, openSessionId);
      await db.collection("orders").updateOne(
        { _id: orderId },
        {
          $set: {
            paymentStatus: "PAID",
            orderStatus: "CONFIRMED",
            stripeSessionId: paidSessionId,
            updatedAt: new Date(),
          },
        }
      );
      return { id: openSessionId, status: "open", url: openUrl };
    },
    create: async () => {
      throw new Error("create should not be called");
    },
    expire: async (id) => {
      expireCalls.push(id);
      return { id, status: "expired" };
    },
  });

  await assert.rejects(
    () =>
      createCheckoutSession({
        userId,
        orderId: String(orderId),
        stripe,
      }),
    (error) => {
      assert.equal(error?.statusCode, 409);
      return true;
    }
  );

  assert.deepEqual(expireCalls, [openSessionId]);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "PAID");
  assert.equal(order?.orderStatus, "CONFIRMED");
  assert.equal(order?.stripeSessionId, paidSessionId);

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "EXPIRED");
});

test("a newly created session is expired and its claim released when the order becomes PAID before attachment", async () => {
  const { orderId, userId } = await seedOrder();
  const newSessionId = `cs_test_new_paid_race_${new ObjectId()}`;
  const newUrl = `https://checkout.stripe.com/c/pay/${newSessionId}`;
  const paidSessionId = `cs_test_paid_before_attach_${new ObjectId()}`;
  const expireCalls = [];

  const stripe = makeStripe({
    create: async () => {
      await db.collection("orders").updateOne(
        { _id: orderId },
        {
          $set: {
            paymentStatus: "PAID",
            orderStatus: "CONFIRMED",
            stripeSessionId: paidSessionId,
            updatedAt: new Date(),
          },
        }
      );

      return { id: newSessionId, status: "open", url: newUrl };
    },
    expire: async (id) => {
      expireCalls.push(id);
      return { id, status: "expired" };
    },
  });

  await assert.rejects(
    () =>
      createCheckoutSession({
        userId,
        orderId: String(orderId),
        stripe,
      }),
    (error) => {
      assert.equal(error?.statusCode, 409);
      return true;
    }
  );

  assert.deepEqual(expireCalls, [newSessionId]);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "PAID");
  assert.equal(order?.orderStatus, "CONFIRMED");
  assert.equal(order?.stripeSessionId, paidSessionId);

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "EXPIRED");
  assert.equal(payments[0]?.stripeSessionId, newSessionId);
});

test("transient order update failures do not expire the claim or session", async () => {
  const { orderId, userId } = await seedOrder();
  const sessionId = `cs_test_transient_db_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  const expireCalls = [];
  const transientError = new Error("Transient database failure");

  const stripe = makeStripe({
    create: async () => ({ id: sessionId, status: "open", url: checkoutUrl }),
    retrieve: async (id) => ({
      id,
      status: "open",
      url: checkoutUrl,
    }),
    expire: async (id) => {
      expireCalls.push(id);
      return { id, status: "expired" };
    },
  });

  const originalDbCollection = db.collection;
  let failNextOrderUpdate = true;

  db.collection = function patchedCollection(name, ...args) {
    const collection = originalDbCollection.call(this, name, ...args);

    if (name !== "orders") {
      return collection;
    }

    return new Proxy(collection, {
      get(target, property) {
        if (property === "updateOne" && failNextOrderUpdate) {
          return async () => {
            failNextOrderUpdate = false;
            throw transientError;
          };
        }

        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  try {
    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error, transientError);
        return true;
      }
    );
  } finally {
    db.collection = originalDbCollection;
  }

  assert.deepEqual(expireCalls, []);

  let payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "PENDING");
  assert.equal(payments[0]?.stripeSessionId, sessionId);
  assert.equal(payments[0]?.checkoutUrl, checkoutUrl);

  let order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "UNPAID");
  assert.equal(order?.orderStatus, "PENDING");
  assert.equal(order?.stripeSessionId, undefined);

  const retryResult = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe,
  });

  assert.deepEqual(retryResult, { sessionId, checkoutUrl });
  assert.deepEqual(expireCalls, []);

  payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "PENDING");
  assert.equal(payments[0]?.stripeSessionId, sessionId);

  order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.stripeSessionId, sessionId);
  assert.equal(order?.paymentStatus, "UNPAID");
});

test("preserves the original Stripe error when claim deletion fails after a definitive failure", async () => {
  const { orderId, userId } = await seedOrder();
  const definitiveError = Object.assign(new Error("Invalid request"), {
    type: "StripeInvalidRequestError",
    statusCode: 400,
  });
  const cleanupError = new Error("Cleanup database failure");

  const stripe = makeStripe({
    create: async () => {
      throw definitiveError;
    },
  });

  const patch = failCollectionMethodOnce({
    collectionName: "payments",
    methodName: "deleteOne",
    error: cleanupError,
  });

  try {
    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error, definitiveError);
        return true;
      }
    );
  } finally {
    patch.restore();
  }

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "PENDING");
});

test("preserves the 502 response when claim deletion fails for an invalid Stripe session", async () => {
  const { orderId, userId } = await seedOrder();
  const cleanupError = new Error("Cleanup database failure");

  const stripe = makeStripe({
    create: async () => ({ id: `cs_test_missing_url_${new ObjectId()}` }),
  });

  const patch = failCollectionMethodOnce({
    collectionName: "payments",
    methodName: "deleteOne",
    error: cleanupError,
  });

  try {
    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error?.statusCode, 502);
        assert.match(error?.message, /Failed to create Stripe Checkout Session/);
        return true;
      }
    );
  } finally {
    patch.restore();
  }

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.status, "PENDING");
});

test("new-session blocked-order cleanup still expires Stripe and preserves 409 when claim expiration fails", async () => {
  const { orderId, userId } = await seedOrder();
  const newSessionId = `cs_test_cleanup_new_${new ObjectId()}`;
  const newUrl = `https://checkout.stripe.com/c/pay/${newSessionId}`;
  const paidSessionId = `cs_test_cleanup_paid_${new ObjectId()}`;
  const cleanupError = new Error("Cleanup database failure");
  const expireCalls = [];

  const stripe = makeStripe({
    create: async () => {
      await db.collection("orders").updateOne(
        { _id: orderId },
        {
          $set: {
            paymentStatus: "PAID",
            orderStatus: "CONFIRMED",
            stripeSessionId: paidSessionId,
            updatedAt: new Date(),
          },
        }
      );

      return { id: newSessionId, status: "open", url: newUrl };
    },
    expire: async (id) => {
      expireCalls.push(id);
      return { id, status: "expired" };
    },
  });

  const patch = failCollectionMethodOnce({
    collectionName: "payments",
    methodName: "updateMany",
    error: cleanupError,
  });

  try {
    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error?.statusCode, 409);
        assert.match(error?.message, /no longer pending payment/);
        return true;
      }
    );
  } finally {
    patch.restore();
  }

  assert.deepEqual(expireCalls, [newSessionId]);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "PAID");
  assert.equal(order?.stripeSessionId, paidSessionId);
});

test("reused-session blocked-order cleanup still expires Stripe and preserves 409 when claim expiration fails", async () => {
  const { orderId, userId } = await seedOrder();
  const openSessionId = `cs_test_cleanup_reuse_${new ObjectId()}`;
  const openUrl = `https://checkout.stripe.com/c/pay/${openSessionId}`;
  const paidSessionId = `cs_test_cleanup_reuse_paid_${new ObjectId()}`;
  const cleanupError = new Error("Cleanup database failure");
  const expireCalls = [];

  await seedPendingPayment({
    orderId,
    userId,
    stripeSessionId: openSessionId,
    checkoutUrl: openUrl,
  });

  const stripe = makeStripe({
    retrieve: async (id) => {
      assert.equal(id, openSessionId);
      await db.collection("orders").updateOne(
        { _id: orderId },
        {
          $set: {
            paymentStatus: "PAID",
            orderStatus: "CONFIRMED",
            stripeSessionId: paidSessionId,
            updatedAt: new Date(),
          },
        }
      );
      return { id: openSessionId, status: "open", url: openUrl };
    },
    expire: async (id) => {
      expireCalls.push(id);
      return { id, status: "expired" };
    },
  });

  const patch = failCollectionMethodOnce({
    collectionName: "payments",
    methodName: "updateMany",
    error: cleanupError,
  });

  try {
    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error?.statusCode, 409);
        assert.match(error?.message, /no longer pending payment/);
        return true;
      }
    );
  } finally {
    patch.restore();
  }

  assert.deepEqual(expireCalls, [openSessionId]);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.paymentStatus, "PAID");
  assert.equal(order?.stripeSessionId, paidSessionId);
});

test("keeps the claim after ambiguous Stripe creation failures", async (t) => {
  const ambiguousErrors = [
    [
      "network error",
      Object.assign(new Error("socket hang up"), {
        type: "StripeConnectionError",
      }),
    ],
    [
      "timeout error",
      Object.assign(new Error("Request timed out"), {
        code: "ETIMEDOUT",
      }),
    ],
    [
      "server error 503",
      Object.assign(new Error("Stripe unavailable"), {
        statusCode: 503,
      }),
    ],
  ];

  for (const [label, stripeError] of ambiguousErrors) {
    await t.test(label, async () => {
      const { orderId, userId } = await seedOrder();
      const stripe = makeStripe({
        create: async () => {
          throw stripeError;
        },
      });

      await assert.rejects(
        () =>
          createCheckoutSession({
            userId,
            orderId: String(orderId),
            stripe,
          }),
        (error) => {
          assert.equal(error, stripeError);
          return true;
        }
      );

      const payments = await db
        .collection("payments")
        .find({ orderId })
        .toArray();
      assert.equal(payments.length, 1);
      assert.equal(payments[0]?.status, "PENDING");
      assert.equal(
        Object.prototype.hasOwnProperty.call(payments[0], "stripeSessionId"),
        false
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(payments[0], "checkoutUrl"),
        false
      );

      const order = await db.collection("orders").findOne({ _id: orderId });
      assert.equal(order?.stripeSessionId, undefined);
    });
  }
});

test("removes the claim after a definitive Stripe creation failure and allows a retry", async () => {
  const { orderId, userId } = await seedOrder();
  const definitiveError = Object.assign(new Error("Invalid request"), {
    type: "StripeInvalidRequestError",
    statusCode: 400,
  });

  const failingStripe = makeStripe({
    create: async () => {
      throw definitiveError;
    },
  });

  await assert.rejects(
    () =>
      createCheckoutSession({
        userId,
        orderId: String(orderId),
        stripe: failingStripe,
      }),
    (error) => {
      assert.equal(error, definitiveError);
      return true;
    }
  );

  assert.equal(
    await db.collection("payments").countDocuments({ orderId }),
    0
  );

  const sessionId = `cs_test_after_failure_${new ObjectId()}`;
  const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  let retryOptions;

  const successStripe = makeStripe({
    create: async (params, options) => {
      retryOptions = options;
      return { id: sessionId, url: checkoutUrl };
    },
  });

  const result = await createCheckoutSession({
    userId,
    orderId: String(orderId),
    stripe: successStripe,
  });

  assert.deepEqual(result, { sessionId, checkoutUrl });
  assert.match(
    retryOptions?.idempotencyKey,
    /^checkout-session:[a-f0-9]{24}$/i
  );

  const payments = await db.collection("payments").find({ orderId }).toArray();
  assert.equal(payments.length, 1);
  assert.equal(payments[0]?.stripeSessionId, sessionId);
  assert.equal(payments[0]?.checkoutUrl, checkoutUrl);

  const order = await db.collection("orders").findOne({ _id: orderId });
  assert.equal(order?.stripeSessionId, sessionId);
});

test("rejects checkout sessions for orders with any cancelled store status", async () => {
  const storeA = new ObjectId();
  const storeB = new ObjectId();
  const cases = [
    {
      label: "partially cancelled mixed-store order",
      storeStatuses: {
        [String(storeA)]: "CANCELLED",
        [String(storeB)]: "PENDING",
      },
    },
    {
      label: "cancelled single-store order",
      storeStatuses: { [String(storeA)]: "CANCELLED" },
    },
    {
      label: "legacy unresolved store status cancelled",
      storeStatuses: {
        [String(storeA)]: "PENDING",
        __unresolved__: "CANCELLED",
      },
    },
  ];

  for (const { label, storeStatuses } of cases) {
    const { orderId, userId } = await seedOrder(42.5);
    await db
      .collection("orders")
      .updateOne({ _id: orderId }, { $set: { storeStatuses } });

    let createCalls = 0;
    const stripe = makeStripe({
      create: async () => {
        createCalls += 1;
        throw new Error(`Stripe create should not be called: ${label}`);
      },
    });

    await assert.rejects(
      () =>
        createCheckoutSession({
          userId,
          orderId: String(orderId),
          stripe,
        }),
      (error) => {
        assert.equal(error?.statusCode, 409, label);
        assert.match(error?.message, /cancelled/i, label);
        return true;
      }
    );

    assert.equal(createCalls, 0, label);
    assert.equal(
      await db.collection("payments").countDocuments({ orderId }),
      0,
      label
    );

    const order = await db.collection("orders").findOne({ _id: orderId });
    assert.equal(order?.paymentStatus, "UNPAID", label);
    assert.equal(order?.orderStatus, "PENDING", label);
    assert.equal(order?.stripeSessionId, undefined, label);
    assert.deepEqual(order?.storeStatuses, storeStatuses, label);
  }
});