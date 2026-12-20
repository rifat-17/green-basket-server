import { getTransactionsCollection } from "./transactions.model.js";
import { TRANSACTION_STATUS } from "./transactions.constant.js";

export async function recordSuccessfulTransactionOnce({
  orderId,
  userId,
  stripeSessionId,
  stripePaymentIntentId = null,
  stripeEventId,
  amount,
  amountCents,
  currency,
  paidAt = null,
}) {
  const now = new Date();

  try {
    await getTransactionsCollection().updateOne(
      { orderId, status: TRANSACTION_STATUS.SUCCEEDED },
      {
        $setOnInsert: {
          orderId,
          userId,
          stripeSessionId,
          stripePaymentIntentId,
          stripeEventId,
          amount,
          amountCents,
          currency,
          status: TRANSACTION_STATUS.SUCCEEDED,
          paidAt,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  } catch (error) {
    // The partial unique index on { orderId } for SUCCEEDED docs guarantees
    // only one success per order; a concurrent insert is already recorded.
    if (error?.code !== 11000) {
      throw error;
    }
  }
}

export async function upsertTransactionBySession({
  orderId,
  userId,
  stripeSessionId,
  stripePaymentIntentId = null,
  stripeEventId,
  amount,
  amountCents,
  currency,
  status,
  paidAt = null,
}) {
  const now = new Date();

  await getTransactionsCollection().updateOne(
    { stripeSessionId },
    {
      $set: {
        orderId,
        userId,
        stripeSessionId,
        stripePaymentIntentId,
        stripeEventId,
        amount,
        amountCents,
        currency,
        status,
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
