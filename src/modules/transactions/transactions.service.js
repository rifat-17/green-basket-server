import { getTransactionsCollection } from "./transactions.model.js";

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
