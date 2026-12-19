import { ObjectId } from "mongodb";

import { getStripeClient } from "../../config/stripe.config.js";
import { resolveUserId } from "../carts/carts.service.js";
import { ORDER_STATUS, PAYMENT_STATUS } from "../orders/orders.constant.js";
import { getOrdersCollection } from "../orders/orders.model.js";
import {
  PAYMENT_CURRENCY,
  PAYMENT_SESSION_STATUS,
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
    payment_method_types: ["card"],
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
    success_url: `${clientOrigin}/checkout/success?session_id={CHECKOUT_SESSION_ID}&orderId=${orderIdString}`,
    cancel_url: `${clientOrigin}/checkout/cancel?orderId=${orderIdString}`,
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
