import { ObjectId } from "mongodb";

import { getStripeClient } from "../../config/stripe.config.js";
import { getCartsCollection } from "../carts/carts.model.js";
import { resolveUserId } from "../carts/carts.service.js";
import { ORDER_STATUS, PAYMENT_STATUS } from "../orders/orders.constant.js";
import { getOrdersCollection } from "../orders/orders.model.js";
import { TRANSACTION_STATUS } from "../transactions/transactions.constant.js";
import { upsertTransactionBySession } from "../transactions/transactions.service.js";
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

async function reuseExistingOpenSession({ stripe, orderId, existingSessionId }) {
  if (!existingSessionId) {
    return null;
  }

  try {
    const existingSession = await stripe.checkout.sessions.retrieve(existingSessionId);

    if (existingSession.status === "open" && existingSession.url) {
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
  } catch (error) {
    if (error?.statusCode) {
      throw error;
    }
    // Session expired or not retrievable; mark old pending records expired and create a new one
  }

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

export async function createCheckoutSession({ userId: userIdInput, orderId: orderIdInput } = {}) {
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

  const stripe = getStripeClient();
  const paymentsCollection = getPaymentsCollection();

  const existingPendingPayment = await paymentsCollection.findOne(
    { orderId, status: PAYMENT_SESSION_STATUS.PENDING },
    { sort: { createdAt: -1 } }
  );

  const candidateSessionId =
    order.stripeSessionId || existingPendingPayment?.stripeSessionId || null;

  const reusableSession = await reuseExistingOpenSession({
    stripe,
    orderId,
    existingSessionId: candidateSessionId,
  });

  if (reusableSession) {
    return reusableSession;
  }

  const clientOrigin = getClientOrigin();
  const orderIdString = String(order._id);
  const userIdString = String(userId);

  const session = await stripe.checkout.sessions.create({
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
  });

  if (!session?.id || !session?.url) {
    throw createHttpError(502, "Failed to create Stripe Checkout Session");
  }

  const now = new Date();

  await paymentsCollection.insertOne({
    orderId: order._id,
    userId,
    stripeSessionId: session.id,
    checkoutUrl: session.url,
    amount: totalAmount,
    amountCents,
    currency: PAYMENT_CURRENCY,
    status: PAYMENT_SESSION_STATUS.PENDING,
    createdAt: now,
    updatedAt: now,
  });

  await ordersCollection.updateOne(
    { _id: order._id },
    {
      $set: {
        stripeSessionId: session.id,
        updatedAt: now,
      },
    }
  );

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

  await upsertTransactionBySession({
    orderId: order._id,
    userId,
    stripeSessionId: session.id,
    stripePaymentIntentId,
    stripeEventId: event.id,
    amount: totalAmount,
    amountCents: expectedAmountCents,
    currency: PAYMENT_CURRENCY,
    status: TRANSACTION_STATUS.SUCCEEDED,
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
