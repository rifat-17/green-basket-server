import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB } from "../src/config/db.js";
import {
  ensurePaymentIndexes,
  getPaymentsCollection,
} from "../src/modules/payments/payments.model.js";

const createdOrderIds = [];

function buildPendingPayment(orderId, sessionSuffix) {
  const now = new Date();

  return {
    orderId,
    userId: new ObjectId(),
    stripeSessionId: `cs_test_pending_${sessionSuffix}_${new ObjectId()}`,
    checkoutUrl: "https://checkout.stripe.com/pay/test",
    amount: 42.5,
    amountCents: 4250,
    currency: "usd",
    status: "PENDING",
    createdAt: now,
    updatedAt: now,
  };
}

before(async () => {
  await connectToMongoDB();
  await ensurePaymentIndexes();
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await getPaymentsCollection().deleteMany({
      orderId: { $in: createdOrderIds },
    });
  }

  await client.close();
});

test("rejects a second PENDING payment for the same order with duplicate-key 11000", async () => {
  const orderId = new ObjectId();
  createdOrderIds.push(orderId);

  const payments = getPaymentsCollection();

  await payments.insertOne(buildPendingPayment(orderId, "first"));

  await assert.rejects(
    () => payments.insertOne(buildPendingPayment(orderId, "second")),
    (error) => {
      assert.equal(error?.code, 11000);
      assert.deepEqual(error?.keyPattern, { orderId: 1 });
      return true;
    }
  );

  assert.equal(await payments.countDocuments({ orderId, status: "PENDING" }), 1);
});

test("allows a new PENDING payment after the previous payment is no longer PENDING", async (t) => {
  for (const nextStatus of ["EXPIRED", "FAILED", "SUCCEEDED"]) {
    await t.test(nextStatus, async () => {
      const orderId = new ObjectId();
      createdOrderIds.push(orderId);

      const payments = getPaymentsCollection();
      const firstInsert = await payments.insertOne(
        buildPendingPayment(orderId, "old")
      );

      await payments.updateOne(
        { _id: firstInsert.insertedId },
        { $set: { status: nextStatus, updatedAt: new Date() } }
      );

      const secondInsert = await payments.insertOne(
        buildPendingPayment(orderId, "new")
      );

      assert.ok(secondInsert.insertedId);
      assert.equal(
        await payments.countDocuments({ orderId, status: "PENDING" }),
        1
      );
      assert.equal(
        await payments.countDocuments({ orderId, status: nextStatus }),
        1
      );
    });
  }
});
