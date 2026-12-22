import { ObjectId } from "mongodb";

import { getStripeClient } from "../../config/stripe.config.js";
import { getCartsCollection } from "../carts/carts.model.js";
import { resolveUserId } from "../carts/carts.service.js";
import {
  ORDERS_COLLECTION,
  ORDER_STATUS,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} from "../orders/orders.constant.js";
import { getOrdersCollection } from "../orders/orders.model.js";
import { USERS_COLLECTION } from "../users/users.constant.js";
import {
  PAYMENT_CURRENCY,
  PAYMENT_SESSION_STATUS,
} from "./payments.constant.js";
import { getPaymentsCollection } from "./payments.model.js";
import {
  validateTransactionStatusFilter,
  validateTransactionsLimit,
  validateTransactionsPage,
} from "./payments.validation.js";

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

function resolveSessionId(sessionIdInput) {
  if (typeof sessionIdInput !== "string" || !sessionIdInput.trim()) {
    throw createHttpError(400, "Valid sessionId is required");
  }

  return sessionIdInput.trim();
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

function hasCancelledStoreStatus(order) {
  const storeStatuses = order?.storeStatuses;

  if (
    !storeStatuses ||
    typeof storeStatuses !== "object" ||
    Array.isArray(storeStatuses)
  ) {
    return false;
  }

  return Object.values(storeStatuses).some(
    (status) => status === ORDER_STATUS.CANCELLED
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

async function expireSingleSessionBeforeCancellation({ stripe, sessionId }) {
  let session;

  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    if (isStripeResourceMissingError(error)) {
      return;
    }

    throw error;
  }

  if (!session) {
    return;
  }

  if (
    session.payment_status === "paid" ||
    session.status === "complete"
  ) {
    throw createHttpError(
      409,
      "Payment has already been completed for this order"
    );
  }

  if (session.status === "expired") {
    return;
  }

  if (session.status !== "open") {
    throw createHttpError(
      502,
      "Unable to verify Stripe Checkout Session status"
    );
  }

  if (typeof stripe?.checkout?.sessions?.expire !== "function") {
    throw createHttpError(
      502,
      "Stripe Checkout Session expiration is unavailable"
    );
  }

  try {
    await stripe.checkout.sessions.expire(session.id);
    return;
  } catch {
    let refreshedSession;

    try {
      refreshedSession = await stripe.checkout.sessions.retrieve(session.id);
    } catch (retrieveError) {
      if (isStripeResourceMissingError(retrieveError)) {
        return;
      }

      throw createHttpError(
        502,
        "Unable to confirm Stripe Checkout Session expiration"
      );
    }

    if (!refreshedSession) {
      return;
    }

    if (
      refreshedSession.payment_status === "paid" ||
      refreshedSession.status === "complete"
    ) {
      throw createHttpError(
        409,
        "Payment has already been completed for this order"
      );
    }

    if (refreshedSession.status === "expired") {
      return;
    }

    throw createHttpError(
      502,
      "Unable to expire active Stripe Checkout Session; please retry"
    );
  }
}

export async function prepareOrderPaymentsForCancellation({
  orderId,
  order,
  stripe: stripeInput,
} = {}) {
  const paymentsCollection = getPaymentsCollection();
  const pendingClaims = await paymentsCollection
    .find(
      { orderId, status: PAYMENT_SESSION_STATUS.PENDING },
      { projection: { _id: 1, stripeSessionId: 1 } }
    )
    .toArray();

  const hasUninitializedClaim = pendingClaims.some(
    (claim) =>
      typeof claim?.stripeSessionId !== "string" || !claim.stripeSessionId.trim()
  );

  if (hasUninitializedClaim) {
    throw createHttpError(
      409,
      "Checkout session is currently initializing; please retry"
    );
  }

  const sessionIds = new Set();

  if (
    typeof order?.stripeSessionId === "string" &&
    order.stripeSessionId.trim()
  ) {
    sessionIds.add(order.stripeSessionId.trim());
  }

  for (const claim of pendingClaims) {
    if (
      typeof claim?.stripeSessionId === "string" &&
      claim.stripeSessionId.trim()
    ) {
      sessionIds.add(claim.stripeSessionId.trim());
    }
  }

  if (sessionIds.size === 0) {
    return;
  }

  const stripe = stripeInput || getStripeClient();

  for (const sessionId of sessionIds) {
    await expireSingleSessionBeforeCancellation({ stripe, sessionId });
  }
}

export async function expireOrderPaymentsAfterCancellation({
  orderId,
} = {}) {
  const paymentsCollection = getPaymentsCollection();

  await expirePendingClaimsSafely(paymentsCollection, {
    orderId,
    status: PAYMENT_SESSION_STATUS.PENDING,
  });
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

  if (order.paymentMethod === PAYMENT_METHOD.CASH_ON_DELIVERY) {
    throw createHttpError(
      400,
      "Cash on delivery orders cannot be paid with Stripe"
    );
  }

  if (hasCancelledStoreStatus(order)) {
    throw createHttpError(
      409,
      "Order contains cancelled items and can no longer be paid"
    );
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

function extractPaymentIntentId(session) {
  if (typeof session?.payment_intent === "string") {
    return session.payment_intent;
  }

  if (session?.payment_intent && typeof session.payment_intent.id === "string") {
    return session.payment_intent.id;
  }

  return null;
}

function buildPurchasedCartItemFilters(orderItems) {
  if (!Array.isArray(orderItems)) {
    return [];
  }

  const filters = [];
  const seen = new Set();

  for (const item of orderItems) {
    if (!item || item.productId === undefined || item.productId === null) {
      continue;
    }

    const quantity = Number(item.quantity);

    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      continue;
    }

    const key = `${String(item.productId)}:${quantity}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    filters.push({ productId: item.productId, quantity });
  }

  return filters;
}

async function clearPurchasedCartItems({ userId, orderItems, now }) {
  const purchasedFilters = buildPurchasedCartItemFilters(orderItems);

  if (purchasedFilters.length === 0) {
    return;
  }

  await getCartsCollection().updateOne(
    { userId },
    {
      $pull: {
        items: { $or: purchasedFilters },
      },
      $set: { updatedAt: now },
    }
  );
}

async function clearPurchasedCartItemsSafely({
  ordersCollection,
  order,
  userId,
  now,
}) {
  if (!order || order.cartClearedAt) {
    return;
  }

  try {
    await clearPurchasedCartItems({
      userId,
      orderItems: order.items,
      now,
    });

    await ordersCollection.updateOne(
      { _id: order._id, cartClearedAt: { $exists: false } },
      { $set: { cartClearedAt: now } }
    );
  } catch {
    // Payment confirmation is authoritative; leave cartClearedAt unset so a retry can clean up.
  }
}

async function markPaymentSucceeded({
  paymentsCollection,
  orderId,
  userId,
  stripeSessionId,
  stripePaymentIntentId,
  amount,
  amountCents,
  currency,
  paidAt,
}) {
  const now = new Date();

  await paymentsCollection.updateOne(
    { stripeSessionId },
    {
      $set: {
        orderId,
        userId,
        stripeSessionId,
        stripePaymentIntentId,
        amount,
        amountCents,
        currency,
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
}

function buildVerifiedOrderResponse(order, stripeSessionId, alreadyProcessed) {
  return {
    _id: order._id,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    totalAmount: order.totalAmount,
    paidAt: order.paidAt ?? null,
    createdAt: order.createdAt,
    sessionId: stripeSessionId,
    alreadyProcessed,
  };
}

export async function verifyCheckoutSession({
  userId: userIdInput,
  orderId: orderIdInput,
  sessionId: sessionIdInput,
  stripe: stripeInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const orderId = resolveOrderId(orderIdInput);
  const sessionId = resolveSessionId(sessionIdInput);

  const ordersCollection = getOrdersCollection();
  const order = await ordersCollection.findOne({ _id: orderId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (String(order.userId) !== String(userId)) {
    throw createHttpError(
      403,
      "You do not have permission to verify this order"
    );
  }

  if (order.paymentMethod === PAYMENT_METHOD.CASH_ON_DELIVERY) {
    throw createHttpError(
      400,
      "Cash on delivery orders cannot be verified with Stripe"
    );
  }

  if (hasCancelledStoreStatus(order)) {
    throw createHttpError(
      409,
      "Order contains cancelled items and can no longer be paid"
    );
  }

  const stripe = stripeInput || getStripeClient();
  let session;

  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    if (isStripeResourceMissingError(error)) {
      throw createHttpError(400, "Checkout session could not be found");
    }

    throw error;
  }

  if (!session || typeof session !== "object") {
    throw createHttpError(400, "Checkout session could not be found");
  }

  const metadataUserId = session.metadata?.userId;

  if (typeof metadataUserId !== "string" || metadataUserId !== String(userId)) {
    throw createHttpError(
      403,
      "You do not have permission to verify this session"
    );
  }

  const orderIdString = String(order._id);
  const metadataOrderId =
    typeof session.metadata?.orderId === "string"
      ? session.metadata.orderId
      : null;
  const clientReferenceId =
    typeof session.client_reference_id === "string"
      ? session.client_reference_id
      : null;

  if (!metadataOrderId && !clientReferenceId) {
    throw createHttpError(
      400,
      "Checkout session is missing an order reference"
    );
  }

  if (metadataOrderId && metadataOrderId !== orderIdString) {
    throw createHttpError(400, "Checkout session order mismatch");
  }

  if (clientReferenceId && clientReferenceId !== orderIdString) {
    throw createHttpError(400, "Checkout session order mismatch");
  }

  if (session.status !== "complete") {
    throw createHttpError(400, "Checkout session is not complete");
  }

  if (session.payment_status !== "paid") {
    throw createHttpError(400, "Payment has not been completed");
  }

  const totalAmount = Number(order.totalAmount);
  const expectedAmountCents = Math.round(
    (totalAmount + Number.EPSILON) * 100
  );

  if (
    !Number.isFinite(totalAmount) ||
    !Number.isSafeInteger(expectedAmountCents) ||
    expectedAmountCents <= 0
  ) {
    throw createHttpError(400, "Invalid order total amount");
  }

  const sessionCurrency =
    typeof session.currency === "string"
      ? session.currency.trim().toLowerCase()
      : null;
  const expectedCurrency =
    typeof order.currency === "string" && order.currency.trim()
      ? order.currency.trim().toLowerCase()
      : PAYMENT_CURRENCY;

  if (sessionCurrency !== expectedCurrency) {
    throw createHttpError(400, "Stripe session currency mismatch");
  }

  if (session.amount_total !== expectedAmountCents) {
    throw createHttpError(400, "Stripe session amount mismatch");
  }

  const stripeSessionId =
    typeof session.id === "string" && session.id.trim()
      ? session.id.trim()
      : sessionId;
  const stripePaymentIntentId = extractPaymentIntentId(session);

  const isAlreadyPaid =
    order.orderStatus === ORDER_STATUS.CONFIRMED &&
    order.paymentStatus === PAYMENT_STATUS.PAID;
  const isAwaitingPayment =
    order.orderStatus === ORDER_STATUS.PENDING &&
    order.paymentStatus === PAYMENT_STATUS.UNPAID;

  if (!isAlreadyPaid && !isAwaitingPayment) {
    throw createHttpError(409, "Order can no longer be paid");
  }

  const paymentsCollection = getPaymentsCollection();
  const now = new Date();

  if (isAlreadyPaid) {
    const existingPayment = await paymentsCollection.findOne({
      $or: [
        { stripeSessionId },
        {
          orderId: order._id,
          userId,
          status: PAYMENT_SESSION_STATUS.SUCCEEDED,
        },
      ],
    });

    if (
      !existingPayment ||
      existingPayment.status !== PAYMENT_SESSION_STATUS.SUCCEEDED
    ) {
      await markPaymentSucceeded({
        paymentsCollection,
        orderId: order._id,
        userId,
        stripeSessionId,
        stripePaymentIntentId,
        amount: totalAmount,
        amountCents: expectedAmountCents,
        currency: expectedCurrency,
        paidAt: order.paidAt instanceof Date ? order.paidAt : now,
      });
    }

    await clearPurchasedCartItemsSafely({
      ordersCollection,
      order,
      userId,
      now,
    });

    return buildVerifiedOrderResponse(order, stripeSessionId, true);
  }

  const transitionedOrder = await ordersCollection.findOneAndUpdate(
    {
      _id: order._id,
      userId,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: PAYMENT_STATUS.UNPAID,
    },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.PAID,
        orderStatus: ORDER_STATUS.CONFIRMED,
        stripeSessionId,
        stripePaymentIntentId,
        paidAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!transitionedOrder) {
    const currentOrder = await ordersCollection.findOne({
      _id: order._id,
      userId,
    });

    if (!currentOrder) {
      throw createHttpError(404, "Order not found");
    }

    if (
      currentOrder.orderStatus === ORDER_STATUS.CONFIRMED &&
      currentOrder.paymentStatus === PAYMENT_STATUS.PAID
    ) {
      const existingPayment = await paymentsCollection.findOne({
        $or: [
          { stripeSessionId },
          {
            orderId: currentOrder._id,
            userId,
            status: PAYMENT_SESSION_STATUS.SUCCEEDED,
          },
        ],
      });

      if (
        !existingPayment ||
        existingPayment.status !== PAYMENT_SESSION_STATUS.SUCCEEDED
      ) {
        await markPaymentSucceeded({
          paymentsCollection,
          orderId: currentOrder._id,
          userId,
          stripeSessionId,
          stripePaymentIntentId,
          amount: totalAmount,
          amountCents: expectedAmountCents,
          currency: expectedCurrency,
          paidAt: currentOrder.paidAt instanceof Date ? currentOrder.paidAt : now,
        });
      }

      await clearPurchasedCartItemsSafely({
        ordersCollection,
        order: currentOrder,
        userId,
        now,
      });

      return buildVerifiedOrderResponse(
        currentOrder,
        stripeSessionId,
        true
      );
    }

    throw createHttpError(
      409,
      "Order state changed and can no longer be verified"
    );
  }

  await markPaymentSucceeded({
    paymentsCollection,
    orderId: transitionedOrder._id,
    userId,
    stripeSessionId,
    stripePaymentIntentId,
    amount: totalAmount,
    amountCents: expectedAmountCents,
    currency: expectedCurrency,
    paidAt: transitionedOrder.paidAt instanceof Date
      ? transitionedOrder.paidAt
      : now,
  });

  await clearPurchasedCartItemsSafely({
    ordersCollection,
    order: transitionedOrder,
    userId,
    now,
  });

  return buildVerifiedOrderResponse(
    transitionedOrder,
    stripeSessionId,
    false
  );
}

function formatAdminTransaction(doc) {
  const customer = doc.customer ?? null;
  const order = doc.order ?? null;
  const orderIdString = doc.orderId ? String(doc.orderId) : null;
  const transactionId =
    doc.stripePaymentIntentId || doc.stripeSessionId || String(doc._id);

  return {
    id: String(doc._id),
    transactionId,
    stripeSessionId: doc.stripeSessionId ?? null,
    stripePaymentIntentId: doc.stripePaymentIntentId ?? null,
    orderId: orderIdString,
    orderNumber: order?._id ? String(order._id) : orderIdString,
    orderStatus: order?.orderStatus ?? null,
    customerId: doc.userId ? String(doc.userId) : null,
    customerName:
      customer?.name ?? order?.deliveryInfo?.customerName ?? null,
    customerEmail: customer?.email ?? null,
    amount: typeof doc.amount === "number" ? doc.amount : 0,
    currency: doc.currency ?? PAYMENT_CURRENCY,
    paymentStatus: doc.status,
    status: doc.status,
    paidAt: doc.paidAt ?? null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

export async function getAdminTransactions({ status, page, limit } = {}) {
  const normalizedStatus = validateTransactionStatusFilter(status);
  const currentPage = validateTransactionsPage(page);
  const pageLimit = validateTransactionsLimit(limit);
  const skip = (currentPage - 1) * pageLimit;

  const matchStage = normalizedStatus ? { status: normalizedStatus } : {};

  const [result] = await getPaymentsCollection()
    .aggregate([
      { $match: matchStage },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          items: [
            { $skip: skip },
            { $limit: pageLimit },
            {
              $lookup: {
                from: USERS_COLLECTION,
                let: { paymentUserId: "$userId" },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $or: [
                          { $eq: ["$_id", "$$paymentUserId"] },
                          {
                            $eq: [
                              { $toString: "$_id" },
                              { $toString: "$$paymentUserId" },
                            ],
                          },
                        ],
                      },
                    },
                  },
                  { $project: { _id: 1, name: 1, email: 1 } },
                ],
                as: "customer",
              },
            },
            {
              $lookup: {
                from: ORDERS_COLLECTION,
                localField: "orderId",
                foreignField: "_id",
                pipeline: [
                  {
                    $project: {
                      _id: 1,
                      orderStatus: 1,
                      paymentStatus: 1,
                      "deliveryInfo.customerName": 1,
                    },
                  },
                ],
                as: "order",
              },
            },
            {
              $addFields: {
                customer: { $arrayElemAt: ["$customer", 0] },
                order: { $arrayElemAt: ["$order", 0] },
              },
            },
          ],
        },
      },
    ])
    .toArray();

  const total = result?.metadata?.[0]?.total ?? 0;
  const totalPages = Math.ceil(total / pageLimit);
  const transactions = (result?.items ?? []).map(formatAdminTransaction);

  return {
    transactions,
    pagination: {
      page: currentPage,
      limit: pageLimit,
      total,
      totalPages,
      hasNextPage: currentPage < totalPages,
      hasPreviousPage: currentPage > 1,
    },
  };
}
