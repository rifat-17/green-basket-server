import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { createOrder } from "../src/modules/orders/orders.service.js";

const createdUserIds = [];
const createdProductIds = [];

const DELIVERY_INFO = {
  customerName: "Payment Method Test",
  contactNumber: "555-0101",
  address: "123 Organic Lane",
};

async function seedCart() {
  const userId = new ObjectId();
  const productId = new ObjectId();
  const storeId = new ObjectId();
  const now = new Date();

  createdUserIds.push(userId);
  createdProductIds.push(productId);

  await db.collection("products").insertOne({
    _id: productId,
    name: "Payment Method Test Apples",
    storeId,
    storeName: "Test Market",
    price: 4,
    stockQuantity: 10,
    availability: true,
    createdAt: now,
    updatedAt: now,
  });

  await db.collection("carts").insertOne({
    userId,
    items: [{ productId, quantity: 2 }],
    createdAt: now,
    updatedAt: now,
  });

  return { userId, productId };
}

before(async () => {
  await connectToMongoDB();
});

after(async () => {
  if (createdUserIds.length > 0) {
    await db.collection("carts").deleteMany({
      userId: { $in: createdUserIds },
    });
    await db.collection("orders").deleteMany({
      userId: { $in: createdUserIds },
    });
  }
  if (createdProductIds.length > 0) {
    await db.collection("products").deleteMany({
      _id: { $in: createdProductIds },
    });
  }
  await client.close();
});

test("defaults paymentMethod to STRIPE when omitted", async () => {
  const { userId } = await seedCart();

  const order = await createOrder({
    userId,
    body: { deliveryInfo: DELIVERY_INFO },
  });

  assert.equal(order.paymentMethod, "STRIPE");
  assert.equal(order.orderStatus, "PENDING");
  assert.equal(order.paymentStatus, "UNPAID");

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedOrder.paymentMethod, "STRIPE");
});

test("persists explicit STRIPE paymentMethod", async () => {
  const { userId } = await seedCart();

  const order = await createOrder({
    userId,
    body: { deliveryInfo: DELIVERY_INFO, paymentMethod: "STRIPE" },
  });

  assert.equal(order.paymentMethod, "STRIPE");

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedOrder.paymentMethod, "STRIPE");
  assert.equal(savedOrder.orderStatus, "PENDING");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart.items.length, 1);
});

test("creates CASH_ON_DELIVERY orders as CONFIRMED and UNPAID and clears the purchased cart items", async () => {
  const { userId } = await seedCart();

  const order = await createOrder({
    userId,
    body: { deliveryInfo: DELIVERY_INFO, paymentMethod: "CASH_ON_DELIVERY" },
  });

  assert.equal(order.paymentMethod, "CASH_ON_DELIVERY");
  assert.equal(order.orderStatus, "CONFIRMED");
  assert.equal(order.paymentStatus, "UNPAID");

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedOrder.paymentMethod, "CASH_ON_DELIVERY");
  assert.equal(savedOrder.orderStatus, "CONFIRMED");
  assert.equal(savedOrder.paymentStatus, "UNPAID");

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart.items.length, 0);

  const paymentCount = await db
    .collection("payments")
    .countDocuments({ orderId: savedOrder._id });
  assert.equal(paymentCount, 0);
});

test("does not duplicate COD orders or clear cart twice for concurrent requests", async () => {
  const { userId } = await seedCart();

  const results = await Promise.allSettled([
    createOrder({
      userId,
      body: {
        deliveryInfo: DELIVERY_INFO,
        paymentMethod: "CASH_ON_DELIVERY",
      },
    }),
    createOrder({
      userId,
      body: {
        deliveryInfo: DELIVERY_INFO,
        paymentMethod: "CASH_ON_DELIVERY",
      },
    }),
  ]);

  const fulfilled = results.filter((result) => result.status === "fulfilled");
  assert.equal(fulfilled.length, 1);

  const orderCount = await db.collection("orders").countDocuments({ userId });
  assert.equal(orderCount, 1);

  const cart = await db.collection("carts").findOne({ userId });
  assert.equal(cart.items.length, 0);
});

test("rejects invalid paymentMethod without creating an order", async () => {
  const { userId } = await seedCart();

  await assert.rejects(
    createOrder({
      userId,
      body: { deliveryInfo: DELIVERY_INFO, paymentMethod: "CARD" },
    }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.message, "Invalid paymentMethod");
      return true;
    }
  );

  const orderCount = await db.collection("orders").countDocuments({ userId });
  assert.equal(orderCount, 0);
});
