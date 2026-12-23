import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import {
  insertOrderWithStockReservation,
  restoreReservedStockForOrder,
} from "../src/modules/orders/orders.stock.js";
import {
  cancelCustomerOrder,
  createOrder,
  updateStoreOrderStatus,
} from "../src/modules/orders/orders.service.js";
import { verifyCheckoutSession } from "../src/modules/payments/payments.service.js";

const createdUserIds = [];
const createdProductIds = [];
const createdOrderIds = [];
const createdStoreIds = [];

const DELIVERY_INFO = {
  customerName: "Stock Reservation Test",
  contactNumber: "555-0105",
  address: "123 Organic Lane",
};

function makeUserId() {
  const id = new ObjectId();
  createdUserIds.push(id);
  return id;
}

async function seedProduct({ stockQuantity = 10, storeId = new ObjectId() } = {}) {
  const productId = new ObjectId();
  const now = new Date();
  createdProductIds.push(productId);

  const product = {
    _id: productId,
    name: `Stock Test Product ${productId}`,
    description: "Stock reservation test product",
    categoryId: new ObjectId(),
    categoryName: "Test Category",
    storeId,
    storeName: "Stock Test Store",
    imageUrl: "https://placehold.co/600x400?text=stock",
    imagePublicId: `test/stock-${productId}`,
    price: 4,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity,
    availability: stockQuantity > 0,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection("products").insertOne(product);
  return product;
}

async function seedCart(userId, items) {
  const now = new Date();
  await db.collection("carts").insertOne({
    userId,
    items,
    createdAt: now,
    updatedAt: now,
  });
}

async function getProduct(productId) {
  return db.collection("products").findOne({ _id: productId });
}

async function cleanupCart(userId) {
  await db.collection("carts").deleteOne({ userId });
}

async function createOrderAndTrack(userId, paymentMethod) {
  const order = await createOrder({
    userId,
    body: { deliveryInfo: DELIVERY_INFO, paymentMethod },
  });
  createdOrderIds.push(new ObjectId(order._id));
  return order;
}

async function failProductUpdateOnce({ failOnCall = 1 } = {}) {
  const originalDbCollection = db.collection;
  let callCount = 0;
  let didFail = false;

  db.collection = function patchedCollection(name, ...args) {
    const collection = originalDbCollection.call(this, name, ...args);

    if (name !== "products") {
      return collection;
    }

    return new Proxy(collection, {
      get(target, prop, receiver) {
        if (prop === "findOneAndUpdate") {
          return async (...updateArgs) => {
            callCount += 1;

            if (!didFail && callCount === failOnCall) {
              didFail = true;
              throw new Error("Simulated product stock update failure");
            }

            return target.findOneAndUpdate(...updateArgs);
          };
        }

        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  return () => {
    db.collection = originalDbCollection;
  };
}

before(async () => {
  await connectToMongoDB();
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db
      .collection("payments")
      .deleteMany({ orderId: { $in: createdOrderIds } });
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
  }
  if (createdUserIds.length > 0) {
    await db.collection("carts").deleteMany({
      userId: { $in: createdUserIds },
    });
  }
  if (createdStoreIds.length > 0) {
    await db.collection("stores").deleteMany({
      _id: { $in: createdStoreIds },
    });
  }
  if (createdProductIds.length > 0) {
    await db
      .collection("products")
      .deleteMany({ _id: { $in: createdProductIds } });
  }
  await client.close();
});

test("reserves stock for COD orders and stores reservation state on the order", async () => {
  const userId = makeUserId();
  const product = await seedProduct({ stockQuantity: 5 });
  await seedCart(userId, [{ productId: product._id, quantity: 2 }]);

  const order = await createOrderAndTrack(userId, "CASH_ON_DELIVERY");

  assert.equal(order.orderStatus, "CONFIRMED");
  assert.equal(order.paymentStatus, "UNPAID");
  assert.equal("stockReservedAt" in order, false);

  const savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 3);
  assert.equal(savedProduct.availability, true);

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.ok(savedOrder.stockReservedAt instanceof Date);
  assert.equal(savedOrder.stockRestoredAt, undefined);
});

test("reserves stock for Stripe orders and reuses a pending order without reserving again", async () => {
  const userId = makeUserId();
  const product = await seedProduct({ stockQuantity: 1 });
  await seedCart(userId, [{ productId: product._id, quantity: 1 }]);

  const firstOrder = await createOrderAndTrack(userId, "STRIPE");

  let savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 0);
  assert.equal(savedProduct.availability, false);

  const secondOrder = await createOrderAndTrack(userId, "STRIPE");
  assert.equal(String(secondOrder._id), String(firstOrder._id));

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 0);
  assert.equal(savedProduct.availability, false);

  const orderCount = await db
    .collection("orders")
    .countDocuments({ userId, paymentMethod: "STRIPE" });
  assert.equal(orderCount, 1);

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(firstOrder._id) });
  assert.ok(savedOrder.stockReservedAt instanceof Date);
});

test("prevents overselling across concurrent customers", async () => {
  const product = await seedProduct({ stockQuantity: 1 });
  const userA = makeUserId();
  const userB = makeUserId();
  await seedCart(userA, [{ productId: product._id, quantity: 1 }]);
  await seedCart(userB, [{ productId: product._id, quantity: 1 }]);

  const results = await Promise.allSettled([
    createOrder({
      userId: userA,
      body: { deliveryInfo: DELIVERY_INFO, paymentMethod: "STRIPE" },
    }),
    createOrder({
      userId: userB,
      body: { deliveryInfo: DELIVERY_INFO, paymentMethod: "STRIPE" },
    }),
  ]);

  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok([400, 409].includes(rejected[0].reason.statusCode));

  for (const result of fulfilled) {
    createdOrderIds.push(new ObjectId(result.value._id));
  }

  const savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 0);
  assert.equal(savedProduct.availability, false);

  const orderCount = await db
    .collection("orders")
    .countDocuments({ userId: { $in: [userA, userB] } });
  assert.equal(orderCount, 1);
});

test("compensates multi-product partial failures and order insertion failures", async () => {
  const productA = await seedProduct({ stockQuantity: 5 });
  const productB = await seedProduct({ stockQuantity: 1 });
  const userId = makeUserId();
  const now = new Date();

  for (const useTransactions of [true, false]) {
    const orderDoc = {
      userId,
      deliveryInfo: DELIVERY_INFO,
      items: [
        { productId: productA._id, name: "A", price: 4, quantity: 1, subtotal: 4 },
        { productId: productB._id, name: "B", price: 4, quantity: 2, subtotal: 8 },
      ],
      totalAmount: 12,
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
      paymentMethod: "STRIPE",
      stockReservedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    await assert.rejects(
      insertOrderWithStockReservation({
        order: orderDoc,
        now,
        useTransactions,
      }),
      (error) => {
        assert.equal(error.statusCode, 409);
        return true;
      }
    );

    const savedA = await getProduct(productA._id);
    const savedB = await getProduct(productB._id);
    assert.equal(savedA.stockQuantity, 5);
    assert.equal(savedA.availability, true);
    assert.equal(savedB.stockQuantity, 1);
    assert.equal(savedB.availability, true);
  }

  const existingOrderId = new ObjectId();
  const now2 = new Date();
  const existingOrder = {
    _id: existingOrderId,
    userId,
    deliveryInfo: DELIVERY_INFO,
    items: [],
    totalAmount: 0,
    orderStatus: "CANCELLED",
    paymentStatus: "UNPAID",
    createdAt: now2,
    updatedAt: now2,
  };
  await db.collection("orders").insertOne(existingOrder);
  createdOrderIds.push(existingOrderId);

  const productC = await seedProduct({ stockQuantity: 5 });

  for (const useTransactions of [true, false]) {
    await assert.rejects(
      insertOrderWithStockReservation({
        order: {
          _id: existingOrderId,
          userId,
          deliveryInfo: DELIVERY_INFO,
          items: [
            {
              productId: productC._id,
              name: "C",
              price: 4,
              quantity: 2,
              subtotal: 8,
            },
          ],
          totalAmount: 8,
          orderStatus: "PENDING",
          paymentStatus: "UNPAID",
          paymentMethod: "STRIPE",
          stockReservedAt: now2,
          createdAt: now2,
          updatedAt: now2,
        },
        now: now2,
        useTransactions,
      }),
      (error) => {
        assert.equal(error.code, 11000);
        return true;
      }
    );

    const savedC = await getProduct(productC._id);
    assert.equal(savedC.stockQuantity, 5);
    assert.equal(savedC.availability, true);
  }
});

test("restores stock exactly once when a customer cancels a COD order", async () => {
  const userId = makeUserId();
  const product = await seedProduct({ stockQuantity: 5 });
  await seedCart(userId, [{ productId: product._id, quantity: 2 }]);

  const order = await createOrderAndTrack(userId, "CASH_ON_DELIVERY");
  await cleanupCart(userId);

  let savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 3);

  await cancelCustomerOrder({ userId, orderId: order._id });

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 5);
  assert.equal(savedProduct.availability, true);

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.ok(savedOrder.stockRestoredAt instanceof Date);

  await assert.rejects(
    cancelCustomerOrder({ userId, orderId: order._id }),
    (error) => {
      assert.equal(error.statusCode, 409);
      return true;
    }
  );

  const restoredAgain = await restoreReservedStockForOrder({
    orderId: order._id,
  });
  assert.equal(restoredAgain, false);

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 5);
});

test("does not deduct stock again during Stripe verification and restores once on manager cancellation", async () => {
  const managerId = new ObjectId();
  const storeId = new ObjectId();
  const userId = makeUserId();
  const now = new Date();

  const storeResult = await db.collection("stores").insertOne({
    _id: storeId,
    name: "Stock Test Store",
    managerId,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  createdStoreIds.push(storeResult.insertedId);

  const product = await seedProduct({ stockQuantity: 5, storeId });
  await seedCart(userId, [{ productId: product._id, quantity: 2 }]);

  const order = await createOrderAndTrack(userId, "STRIPE");
  let savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 3);

  const sessionId = `cs_test_stock_${new ObjectId()}`;
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async () => ({
          id: sessionId,
          status: "complete",
          payment_status: "paid",
          currency: "usd",
          amount_total: Math.round(order.totalAmount * 100),
          metadata: { userId: String(userId), orderId: String(order._id) },
          client_reference_id: String(order._id),
        }),
      },
    },
  };

  const verified = await verifyCheckoutSession({
    userId,
    orderId: String(order._id),
    sessionId,
    stripe,
  });
  assert.equal(verified.paymentStatus, "PAID");
  assert.equal(verified.orderStatus, "CONFIRMED");

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 3);

  const duplicateVerification = await verifyCheckoutSession({
    userId,
    orderId: String(order._id),
    sessionId,
    stripe,
  });
  assert.equal(duplicateVerification.alreadyProcessed, true);

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 3);

  await updateStoreOrderStatus({
    managerId: String(managerId),
    orderId: order._id,
    body: { orderStatus: "CANCELLED" },
  });

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 5);
  assert.equal(savedProduct.availability, true);

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.ok(savedOrder.stockRestoredAt instanceof Date);

  await assert.rejects(
    updateStoreOrderStatus({
      managerId: String(managerId),
      orderId: order._id,
      body: { orderStatus: "CANCELLED" },
    }),
    (error) => {
      assert.equal(error.statusCode, 409);
      return true;
    }
  );

  savedProduct = await getProduct(product._id);
  assert.equal(savedProduct.stockQuantity, 5);
});

test("restores only the cancelled store's items in mixed-store orders and remaining items once on final cancellation", async () => {
  const managerAId = new ObjectId();
  const managerBId = new ObjectId();
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const userId = makeUserId();
  const now = new Date();

  for (const [storeId, managerId, name] of [
    [storeAId, managerAId, "Stock Mixed Store A"],
    [storeBId, managerBId, "Stock Mixed Store B"],
  ]) {
    const result = await db.collection("stores").insertOne({
      _id: storeId,
      name,
      managerId,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    createdStoreIds.push(result.insertedId);
  }

  const productA = await seedProduct({ stockQuantity: 5, storeId: storeAId });
  const productB = await seedProduct({ stockQuantity: 5, storeId: storeBId });
  await seedCart(userId, [
    { productId: productA._id, quantity: 2 },
    { productId: productB._id, quantity: 1 },
  ]);

  const order = await createOrderAndTrack(userId, "CASH_ON_DELIVERY");
  await cleanupCart(userId);

  let savedA = await getProduct(productA._id);
  let savedB = await getProduct(productB._id);
  assert.equal(savedA.stockQuantity, 3);
  assert.equal(savedB.stockQuantity, 4);

  const partialCancel = await updateStoreOrderStatus({
    managerId: String(managerAId),
    orderId: order._id,
    body: { orderStatus: "CANCELLED" },
  });
  assert.equal(partialCancel.orderStatus, "CANCELLED");
  assert.equal(partialCancel.overallOrderStatus, "CONFIRMED");

  savedA = await getProduct(productA._id);
  savedB = await getProduct(productB._id);
  assert.equal(savedA.stockQuantity, 5);
  assert.equal(savedB.stockQuantity, 4);

  const savedAfterPartial = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedAfterPartial.stockRestoredAt, undefined);
  assert.deepEqual(savedAfterPartial.stockRestoredStores, [String(storeAId)]);

  await updateStoreOrderStatus({
    managerId: String(managerBId),
    orderId: order._id,
    body: { orderStatus: "CANCELLED" },
  });

  savedA = await getProduct(productA._id);
  savedB = await getProduct(productB._id);
  assert.equal(savedA.stockQuantity, 5);
  assert.equal(savedB.stockQuantity, 5);
  assert.equal(savedA.availability, true);
  assert.equal(savedB.availability, true);

  const savedAfterFull = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedAfterFull.orderStatus, "CANCELLED");
  assert.ok(savedAfterFull.stockRestoredAt instanceof Date);

  await assert.rejects(
    updateStoreOrderStatus({
      managerId: String(managerBId),
      orderId: order._id,
      body: { orderStatus: "CANCELLED" },
    }),
    (error) => {
      assert.equal(error.statusCode, 409);
      return true;
    }
  );

  savedA = await getProduct(productA._id);
  savedB = await getProduct(productB._id);
  assert.equal(savedA.stockQuantity, 5);
  assert.equal(savedB.stockQuantity, 5);
});

test("retries stock restoration after failure without double restoring", async () => {
  const userId = makeUserId();
  const productA = await seedProduct({ stockQuantity: 5 });
  const productB = await seedProduct({ stockQuantity: 5 });
  await seedCart(userId, [
    { productId: productA._id, quantity: 2 },
    { productId: productB._id, quantity: 1 },
  ]);

  const order = await createOrderAndTrack(userId, "STRIPE");

  let productAState = await getProduct(productA._id);
  let productBState = await getProduct(productB._id);
  assert.equal(productAState.stockQuantity, 3);
  assert.equal(productBState.stockQuantity, 4);

  const restoreFallback = await failProductUpdateOnce({ failOnCall: 2 });

  try {
    await assert.rejects(
      restoreReservedStockForOrder({
        orderId: order._id,
        useTransactions: false,
      }),
      /Simulated product stock update failure/
    );
  } finally {
    restoreFallback();
  }

  productAState = await getProduct(productA._id);
  productBState = await getProduct(productB._id);
  assert.equal(productAState.stockQuantity, 3);
  assert.equal(productBState.stockQuantity, 4);

  const savedAfterFailure = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(order._id) });
  assert.equal(savedAfterFailure.stockRestoredAt, undefined);
  assert.equal(savedAfterFailure.stockRestoreClaimedAt, undefined);

  const restored = await restoreReservedStockForOrder({
    orderId: order._id,
    useTransactions: false,
  });
  assert.equal(restored, true);

  productAState = await getProduct(productA._id);
  productBState = await getProduct(productB._id);
  assert.equal(productAState.stockQuantity, 5);
  assert.equal(productBState.stockQuantity, 5);
  assert.equal(productAState.availability, true);
  assert.equal(productBState.availability, true);

  const restoredAgain = await restoreReservedStockForOrder({
    orderId: order._id,
    useTransactions: false,
  });
  assert.equal(restoredAgain, false);

  productAState = await getProduct(productA._id);
  productBState = await getProduct(productB._id);
  assert.equal(productAState.stockQuantity, 5);
  assert.equal(productBState.stockQuantity, 5);
});
