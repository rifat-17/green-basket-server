import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import {
  getCustomerOrders,
  getCustomerOrderStatus,
} from "../src/modules/orders/orders.service.js";

const createdOrderIds = [];

async function seedOrder({ userId, paymentMethod }) {
  const orderId = new ObjectId();
  const now = new Date();
  const order = {
    _id: orderId,
    userId,
    deliveryInfo: {
      customerName: "Payment Method Response Test",
      contactNumber: "555-0101",
      address: "123 Organic Lane",
    },
    items: [],
    totalAmount: 12.5,
    orderStatus: "CONFIRMED",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
  };

  if (paymentMethod !== undefined) {
    order.paymentMethod = paymentMethod;
  }

  await db.collection("orders").insertOne(order);
  createdOrderIds.push(orderId);

  return orderId;
}

async function getResponses(orderId, userId) {
  const orders = await getCustomerOrders({ userId });
  const listedOrder = orders.find(
    (order) => String(order._id) === String(orderId)
  );
  const statusOrder = await getCustomerOrderStatus({ userId, orderId });

  return { listedOrder, statusOrder };
}

before(async () => {
  await connectToMongoDB();
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db
      .collection("orders")
      .deleteMany({ _id: { $in: createdOrderIds } });
  }
  await client.close();
});

test("returns STRIPE paymentMethod in customer order list and status responses", async () => {
  const userId = new ObjectId();
  const orderId = await seedOrder({ userId, paymentMethod: "STRIPE" });

  const { listedOrder, statusOrder } = await getResponses(orderId, userId);

  assert.equal(listedOrder.paymentMethod, "STRIPE");
  assert.equal(statusOrder.paymentMethod, "STRIPE");
});

test("returns CASH_ON_DELIVERY paymentMethod in customer order list and status responses", async () => {
  const userId = new ObjectId();
  const orderId = await seedOrder({
    userId,
    paymentMethod: "CASH_ON_DELIVERY",
  });

  const { listedOrder, statusOrder } = await getResponses(orderId, userId);

  assert.equal(listedOrder.paymentMethod, "CASH_ON_DELIVERY");
  assert.equal(statusOrder.paymentMethod, "CASH_ON_DELIVERY");
});

test("returns null paymentMethod for legacy orders without one", async () => {
  const userId = new ObjectId();
  const orderId = await seedOrder({ userId });

  const { listedOrder, statusOrder } = await getResponses(orderId, userId);

  assert.equal(listedOrder.paymentMethod, null);
  assert.equal(statusOrder.paymentMethod, null);
});
