import { ObjectId } from "mongodb";

import { getStripeClient } from "../../config/stripe.config.js";
import { getCartsCollection } from "../carts/carts.model.js";
import { resolveUserId } from "../carts/carts.service.js";
import { ORDER_STATUS, PAYMENT_STATUS } from "../orders/orders.constant.js";
import { getOrdersCollection } from "../orders/orders.model.js";
import { TRANSACTION_STATUS } from "../transactions/transactions.constant.js";
import { upsertTransactionBySession, recordSuccessfulTransactionOnce } from "../transactions/transactions.service.js";
import {
  PAYMENT_CURRENCY,
  PAYMENT_SESSION_STATUS,
  STRIPE_WEBHOOK_EVENTS,
} from "./payments.constant.js";
import { getPaymentsCollection } from "./payments.model.js";

const DEFAULT_CLIENT_URL = "http://localhost:3000";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function getClientOrigin() {
  const raw = process.env.CLIENT_URL || DEFAULT_CLIENT_URL;
  const firstOrigin = raw
    .split(",")
    .map((origin) => origin.trim())
    .find(Boolean);

  return (firstOrigin || DEFAULT_CLIENT_URL).replace(/\/+$/, "");
}

function resolveOrderId(orderIdInput) {
  if (typeof orderIdInput !== "string" || !ObjectId.isValid(orderIdInput.trim())) {
    throw createHttpError(400, "Valid orderId is required");
  }

  return new ObjectId(orderIdInput.trim());
}

function isStripeResourceMissingError(error) {
  return (
    error?.code === "resource_missing" ||
    error?.raw?.code === "resource_missing" ||
    error?.statusCode === 404
  );
}

export async function reuseExistingOpenSession({ stripe, orderId, existingSessionId }) {
  if (!existingSessionId) {
    return null;
  }

  let existingSession;

  try {
    existingSession = await stripe.checkout.sessions.retrieve(existingSessionId);
  } catch (error) {
    if (!isStripeResourceMissingError(error)) {
      throw error;
    }
  }

  if (existingSession) {
    if (existingSession.status === "open") {
      if (!existingSession.url) {
        throw createHttpError(
          502,
          "Stripe Checkout Session is missing a checkout URL"
        );
      }

      return {
        sessionId: existingSession.id,
        checkoutUrl: existingSession.url,
      };
    }

    if (
      existingSession.status === "complete" ||
      existingSession.payment_status === "paid"
    ) {
      throw createHttpError(
        400,
        "Checkout session has already been completed for this order"
      );
    }

    if (existingSession.status !== "expired") {
      throw createHttpError(502, "Unexpected Stripe Checkout Session status");
    }
  }

  // Only a confirmed expired or missing session may be replaced.
  await getPaymentsCollection().updateMany(
    {
      orderId,
      stripeSessionId: existingSessionId,
      status: PAYMENT_SESSION_STATUS.PENDING,
    },
    {
      $set: {
        status: PAYMENT_SESSION_STATUS.EXPIRED,
        updatedAt: new Date(),
      },
    }
  );

  return null;
}

function isStripeIdempotencyInProgressError(error) {
  const code = error?.code ?? error?.raw?.code;
  const message = error?.message ?? error?.raw?.message ?? "";

  return (
    error?.statusCode === 409 ||
    code === "idempotency_key_in_use" ||
    /in[- ]progress/i.test(message)
  );
}

function isAmbiguousStripeCreationFailure(error) {
  if (error?.type === "StripeConnectionError" || error?.code === "ETIMEDOUT") {
    return true;
  }

  const statusCode = error?.statusCode ?? error?.raw?.statusCode;

  if (typeof statusCode !== "number") {
    return true;
  }

  return statusCode >= 500 || statusCode === 408 || statusCode === 409;
}

function buildCheckoutSessionParams({
  orderIdString,
  userIdString,
  amountCents,
  clientOrigin,
}) {
  return {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    client_reference_id: orderIdString,
    line_items: [
      {
        price_data: {
          currency: PAYMENT_CURRENCY,
          unit_amount: amountCents,
          product_data: {
            name: `GreenBasket Order #${orderIdString.slice(-6).toUpperCase()}`,
          },
        },
        quantity: 1,
      },
    ],
    metadata: {
      orderId: orderIdString,
      userId: userIdString,
    },
    success_url: `${clientOrigin}/dashboard/customer/success?session_id={CHECKOUT_SESSION_ID}&orderId=${orderIdString}`,
    cancel_url: `${clientOrigin}/dashboard/customer/cancel?orderId=${orderIdString}`,
  };
}

async function attachSessionToEligibleOrder({
  ordersCollection,
  orderId,
  sessionId,
}) {
  const result = await ordersCollection.updateOne(
    {
      _id: orderId,
      paymentStatus: PAYMENT_STATUS.UNPAID,
      orderStatus: ORDER_STATUS.PENDING,
    },
    {
      $set: {
        stripeSessionId: sessionId,
        updatedAt: new Date(),
      },
    }
  );

  if (result.matchedCount > 0) {
    return { attached: true, currentOrder: null };
  }

  const currentOrder = await ordersCollection.findOne({ _id: orderId });
  return { attached: false, currentOrder };
}

function isOrderAwaitingPayment(order) {
  return (
    order?.paymentStatus === PAYMENT_STATUS.UNPAID &&
    order?.orderStatus === ORDER_STATUS.PENDING
  );
}

async function expireCheckoutSessionIfOpen({ stripe, session }) {
  if (!session?.id || (session.status && session.status !== "open")) {
    return;
  }

  if (typeof stripe?.checkout?.sessions?.expire !== "function") {
    return;
  }

  try {
    await stripe.checkout.sessions.expire(session.id);
  } catch {
    // Session may already be completed, expired, or otherwise non-expirable.
  }
}

async function deletePendingClaimSafely(paymentsCollection, claimId) {
  try {
    await paymentsCollection.deleteOne({
      _id: claimId,
      status: PAYMENT_SESSION_STATUS.PENDING,
      stripeSessionId: { $exists: false },
    });
  } catch {
    // Cleanup failures must not replace the original checkout error.
  }
}

async function expirePendingClaimsSafely(paymentsCollection, filter) {
  try {
    await paymentsCollection.updateMany(filter, {
      $set: {
        status: PAYMENT_SESSION_STATUS.EXPIRED,
        updatedAt: new Date(),
      },
    });
  } catch {
    // Cleanup failures must not replace the original checkout error.
  }
}

async function reuseOpenCheckoutSession({
  stripe,
  ordersCollection,
  paymentsCollection,
  orderId,
  existingSessionId,
}) {
  const reusableSession = await reuseExistingOpenSession({
    stripe,
    orderId,
    existingSessionId,
  });

  if (!reusableSession) {
    return null;
  }

  const attachment = await attachSessionToEligibleOrder({
    ordersCollection,
    orderId,
    sessionId: reusableSession.sessionId,
  });

  if (attachment.attached) {
    return reusableSession;
  }

  if (isOrderAwaitingPayment(attachment.currentOrder)) {
    throw createHttpError(
      409,
      "Order state changed during checkout; please retry"
    );
  }

  await expirePendingClaimsSafely(paymentsCollection, {
    orderId,
    stripeSessionId: reusableSession.sessionId,
    status: PAYMENT_SESSION_STATUS.PENDING,
  });

  await expireCheckoutSessionIfOpen({
    stripe,
    session: { id: reusableSession.sessionId, status: "open" },
  });

  throw createHttpError(409, "Order is no longer pending payment");
}

export async function createCheckoutSession({
  userId: userIdInput,
  orderId: orderIdInput,
  stripe: stripeInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const orderId = resolveOrderId(orderIdInput);

  const ordersCollection = getOrdersCollection();
  const order = await ordersCollection.findOne({ _id: orderId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (String(order.userId) !== String(userId)) {
    throw createHttpError(403, "You do not have permission to pay for this order");
  }

  if (
    order.orderStatus !== ORDER_STATUS.PENDING ||
    order.paymentStatus !== PAYMENT_STATUS.UNPAID
  ) {
    throw createHttpError(400, "Only pending unpaid orders can be checked out");
  }

  const totalAmount = Number(order.totalAmount);
  const amountCents = Math.round((totalAmount + Number.EPSILON) * 100);

  if (!Number.isFinite(totalAmount) || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw createHttpError(400, "Invalid order total amount");
  }

  const stripe = stripeInput || getStripeClient();
  const paymentsCollection = getPaymentsCollection();

  const existingPendingPayment = await paymentsCollection.findOne(
    { orderId, status: PAYMENT_SESSION_STATUS.PENDING },
    { sort: { createdAt: -1 } }
  );

  const candidateSessionId =
    order.stripeSessionId || existingPendingPayment?.stripeSessionId || null;

  const reusableSession = await reuseOpenCheckoutSession({
    stripe,
    ordersCollection,
    paymentsCollection,
    orderId,
    existingSessionId: candidateSessionId,
  });

  if (reusableSession) {
    return reusableSession;
  }

  const clientOrigin = getClientOrigin();
  const orderIdString = String(order._id);
  const userIdString = String(userId);
  const now = new Date();

  let claim;

  try {
    claim = {
      _id: new ObjectId(),
      orderId: order._id,
      userId,
      amount: totalAmount,
      amountCents,
      currency: PAYMENT_CURRENCY,
      status: PAYMENT_SESSION_STATUS.PENDING,
      createdAt: now,
      updatedAt: now,
    };
    await paymentsCollection.insertOne(claim);
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }

    const existingPendingClaim = await paymentsCollection.findOne(
      { orderId, status: PAYMENT_SESSION_STATUS.PENDING },
      { sort: { createdAt: -1 } }
    );

    if (!existingPendingClaim) {
      throw createHttpError(
        409,
        "Checkout session creation is already in progress; please retry"
      );
    }

    if (existingPendingClaim.stripeSessionId) {
      const existingOpenSession = await reuseOpenCheckoutSession({
        stripe,
        ordersCollection,
        paymentsCollection,
        orderId,
        existingSessionId: existingPendingClaim.stripeSessionId,
      });

      if (existingOpenSession) {
        return existingOpenSession;
      }

      throw createHttpError(
        409,
        "Checkout session is no longer open; please retry"
      );
    }

    claim = existingPendingClaim;
  }

  let session;

  try {
    session = await stripe.checkout.sessions.create(
      buildCheckoutSessionParams({
        orderIdString,
        userIdString,
        amountCents,
        clientOrigin,
      }),
      { idempotencyKey: `checkout-session:${claim._id}` }
    );
  } catch (error) {
    if (isStripeIdempotencyInProgressError(error)) {
      throw createHttpError(
        409,
        "Checkout session creation is already in progress; please retry"
      );
    }

    if (!isAmbiguousStripeCreationFailure(error)) {
      await deletePendingClaimSafely(paymentsCollection, claim._id);
    }

    throw error;
  }

  if (!session?.id || !session?.url) {
    await deletePendingClaimSafely(paymentsCollection, claim._id);

    throw createHttpError(502, "Failed to create Stripe Checkout Session");
  }

  const completedAt = new Date();

  await paymentsCollection.updateOne(
    { _id: claim._id, status: PAYMENT_SESSION_STATUS.PENDING },
    {
      $set: {
        stripeSessionId: session.id,
        checkoutUrl: session.url,
        updatedAt: completedAt,
      },
    }
  );

  const attachment = await attachSessionToEligibleOrder({
    ordersCollection,
    orderId,
    sessionId: session.id,
  });

  if (!attachment.attached) {
    if (isOrderAwaitingPayment(attachment.currentOrder)) {
      throw createHttpError(
        409,
        "Order state changed during checkout; please retry"
      );
    }

    await expirePendingClaimsSafely(paymentsCollection, {
      _id: claim._id,
      status: PAYMENT_SESSION_STATUS.PENDING,
    });

    await expireCheckoutSessionIfOpen({ stripe, session });

    throw createHttpError(409, "Order is no longer pending payment");
  }

  return {
    sessionId: session.id,
    checkoutUrl: session.url,
  };
}

function getWebhookSecret() {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();

  if (!secret) {
    throw createHttpError(
      500,
      "Stripe webhook is not configured: set STRIPE_WEBHOOK_SECRET"
    );
  }

  return secret;
}

function constructStripeWebhookEvent({ rawBody, signature }) {
  if (!signature || typeof signature !== "string") {
    throw createHttpError(400, "Missing Stripe signature header");
  }

  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") {
    throw createHttpError(400, "Raw request body is required for webhook verification");
  }

  const stripe = getStripeClient();
  const webhookSecret = getWebhookSecret();

  try {
    return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    throw createHttpError(400, "Invalid Stripe webhook signature");
  }
}

function extractSessionIdentifiers(session) {
  const rawOrderId =
    session?.metadata?.orderId || session?.client_reference_id || null;
  const rawUserId = session?.metadata?.userId || null;

  if (typeof rawOrderId !== "string" || !ObjectId.isValid(rawOrderId)) {
    throw createHttpError(400, "Invalid or missing orderId in Stripe metadata");
  }

  if (typeof rawUserId !== "string" || !ObjectId.isValid(rawUserId)) {
    throw createHttpError(400, "Invalid or missing userId in Stripe metadata");
  }

  return {
    orderId: new ObjectId(rawOrderId),
    userId: new ObjectId(rawUserId),
  };
}

function extractPaymentIntentId(session) {
  if (typeof session?.payment_intent === "string") {
    return session.payment_intent;
  }

  if (session?.payment_intent && typeof session.payment_intent.id === "string") {
    return session.payment_intent.id;
  }

  return null;
}

async function handleSuccessfulCheckoutSession({ event, session }) {
  // Never mark payment successful solely on session completion; verify payment_status.
  if (session?.payment_status !== "paid") {
    return {
      received: true,
      handled: true,
      eventType: event.type,
      status: "awaiting_payment",
    };
  }

  const { orderId, userId } = extractSessionIdentifiers(session);
  const ordersCollection = getOrdersCollection();
  const order = await ordersCollection.findOne({ _id: orderId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (String(order.userId) !== String(userId)) {
    throw createHttpError(400, "Order ownership mismatch in Stripe metadata");
  }

  const totalAmount = Number(order.totalAmount);
  const expectedAmountCents = Math.round((totalAmount + Number.EPSILON) * 100);
  const sessionCurrency =
    typeof session?.currency === "string"
      ? session.currency.toLowerCase()
      : null;

  if (sessionCurrency !== PAYMENT_CURRENCY) {
    throw createHttpError(400, "Stripe session currency mismatch");
  }

  if (session?.amount_total !== expectedAmountCents) {
    throw createHttpError(400, "Stripe session amount mismatch");
  }

  const now = new Date();
  const paidAt = order.paidAt instanceof Date ? order.paidAt : now;
  const stripePaymentIntentId = extractPaymentIntentId(session);

  // Atomically transition UNPAID -> PAID so duplicate webhooks do not re-clear the cart.
  const transitionedOrder = await ordersCollection.findOneAndUpdate(
    { _id: order._id, paymentStatus: { $ne: "PAID" } },
    {
      $set: {
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        stripeSessionId: session.id,
        stripePaymentIntentId,
        paidAt,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  await getPaymentsCollection().updateOne(
    { stripeSessionId: session.id },
    {
      $set: {
        orderId: order._id,
        userId,
        stripeSessionId: session.id,
        stripePaymentIntentId,
        amount: totalAmount,
        amountCents: expectedAmountCents,
        currency: PAYMENT_CURRENCY,
        status: PAYMENT_SESSION_STATUS.SUCCEEDED,
        paidAt,
        updatedAt: now,
      },
      $setOnInsert: {
        createdAt: now,
      },
    },
    { upsert: true }
  );

  await recordSuccessfulTransactionOnce({
    orderId: order._id,
    userId,
    stripeSessionId: session.id,
    stripePaymentIntentId,
    stripeEventId: event.id,
    amount: totalAmount,
    amountCents: expectedAmountCents,
    currency: PAYMENT_CURRENCY,
    paidAt,
  });

  if (transitionedOrder) {
    await getCartsCollection().updateOne(
      { userId },
      {
        $set: {
          items: [],
          updatedAt: now,
        },
      }
    );
  }

  return {
    received: true,
    handled: true,
    eventType: event.type,
    orderId: String(order._id),
    alreadyProcessed: !transitionedOrder,
  };
}

async function handleFailedCheckoutSession({ event, session }) {
  const { orderId, userId } = extractSessionIdentifiers(session);
  const ordersCollection = getOrdersCollection();
  const order = await ordersCollection.findOne({ _id: orderId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (String(order.userId) !== String(userId)) {
    throw createHttpError(400, "Order ownership mismatch in Stripe metadata");
  }

  // Never downgrade an already-paid order.
  if (order.paymentStatus === "PAID") {
    return {
      received: true,
      handled: true,
      eventType: event.type,
      orderId: String(order._id),
      alreadyProcessed: true,
    };
  }

  const now = new Date();
  const totalAmount = Number(order.totalAmount);
  const amountCents = Math.round((totalAmount + Number.EPSILON) * 100);
  const stripePaymentIntentId = extractPaymentIntentId(session);

  await ordersCollection.updateOne(
    { _id: order._id, paymentStatus: { $ne: "PAID" } },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.UNPAID,
        stripeSessionId: session.id,
        updatedAt: now,
      },
    }
  );

  await getPaymentsCollection().updateOne(
    { stripeSessionId: session.id },
    {
      $set: {
        orderId: order._id,
        userId,
        stripeSessionId: session.id,
        stripePaymentIntentId,
        amount: totalAmount,
        amountCents,
        currency: PAYMENT_CURRENCY,
        status: PAYMENT_SESSION_STATUS.FAILED,
        updatedAt: now,
      },
      $setOnInsert: {
        createdAt: now,
      },
    },
    { upsert: true }
  );

  await upsertTransactionBySession({
    orderId: order._id,
    userId,
    stripeSessionId: session.id,
    stripePaymentIntentId,
    stripeEventId: event.id,
    amount: totalAmount,
    amountCents,
    currency: PAYMENT_CURRENCY,
    status: TRANSACTION_STATUS.FAILED,
    paidAt: null,
  });

  return {
    received: true,
    handled: true,
    eventType: event.type,
    orderId: String(order._id),
  };
}

export async function handleStripeWebhook({ rawBody, signature }) {
  const event = constructStripeWebhookEvent({ rawBody, signature });
  const session = event?.data?.object;

  if (
    event.type === STRIPE_WEBHOOK_EVENTS.CHECKOUT_SESSION_COMPLETED ||
    event.type === STRIPE_WEBHOOK_EVENTS.CHECKOUT_SESSION_ASYNC_PAYMENT_SUCCEEDED
  ) {
    return handleSuccessfulCheckoutSession({ event, session });
  }

  if (event.type === STRIPE_WEBHOOK_EVENTS.CHECKOUT_SESSION_ASYNC_PAYMENT_FAILED) {
    return handleFailedCheckoutSession({ event, session });
  }

  return {
    received: true,
    handled: false,
    eventType: event.type,
  };
}
