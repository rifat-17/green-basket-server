import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://store-manager-overview-test.local";
const AUDIENCE = "store-manager-overview-test.local";
const TEST_PREFIX = "store-manager-overview-test-";

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;

const users = {};
const tokens = {};
const stores = {};
const products = {};
const orders = {};
const createdUserIds = [];
const createdStoreIds = [];
const createdProductIds = [];
const createdOrderIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "store-manager-overview-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function getOverview(token, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(
    `${apiBaseUrl}/api/v1/analytics/store-manager/overview${query}`,
    { headers }
  );
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function buildProduct(store, name, stockQuantity, overrides = {}) {
  const now = new Date();

  return {
    name,
    description: `${name} description`,
    categoryId: new ObjectId(),
    categoryName: "Test Category",
    storeId: store._id,
    storeName: store.name,
    imageUrl: "https://placehold.co/600x400?text=test",
    imagePublicId: `test/${name}`,
    price: 10,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity,
    availability: stockQuantity > 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildOrder({
  items,
  totalAmount,
  createdAt,
  orderStatus = "PENDING",
  paymentStatus = "UNPAID",
  storeStatuses,
}) {
  return {
    userId: users.CUSTOMER,
    deliveryInfo: {
      customerName: "Overview Test Customer",
      contactNumber: "555-0101",
      address: "1 Overview Street",
    },
    items,
    totalAmount,
    orderStatus,
    paymentStatus,
    ...(storeStatuses ? { storeStatuses } : {}),
    createdAt,
    updatedAt: createdAt,
  };
}

function snapshotItem(product, store, quantity) {
  const subtotal = product.price * quantity;

  return {
    productId: product._id,
    name: product.name,
    storeId: store._id,
    storeName: store.name,
    price: product.price,
    quantity,
    subtotal,
  };
}

function legacyItem(product, quantity) {
  return {
    productId: product._id,
    name: product.name,
    price: product.price,
    quantity,
    subtotal: product.price * quantity,
  };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "store-manager-overview-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  await connectToMongoDB();

  const now = new Date();
  for (const [key, role] of [
    ["MANAGER_A", "STORE_MANAGER"],
    ["MANAGER_B", "STORE_MANAGER"],
    ["MANAGER_EMPTY", "STORE_MANAGER"],
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["CUSTOMER", "CUSTOMER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Store Manager Overview ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    createdUserIds.push(result.insertedId);
    users[key] = result.insertedId;
    tokens[key] = await signToken(String(result.insertedId));
  }

  for (const [key, name, managerKey, isActive] of [
    ["STORE_A", "Store A", "MANAGER_A", true],
    ["STORE_B", "Store B", "MANAGER_B", true],
    ["STORE_EMPTY", "Store Empty", "MANAGER_EMPTY", true],
    ["STORE_INACTIVE", "Store Inactive", "MANAGER_INACTIVE_STORE", false],
  ]) {
    const doc = {
      name: `${TEST_PREFIX}${name}`,
      managerId: users[managerKey],
      isActive,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("stores").insertOne(doc);
    createdStoreIds.push(result.insertedId);
    stores[key] = { ...doc, _id: result.insertedId };
  }

  const productDocs = {
    A1: buildProduct(stores.STORE_A, "Overview Apples", 20, { price: 2 }),
    A2: buildProduct(stores.STORE_A, "Overview Carrots", 0, { price: 1.5 }),
    A3: buildProduct(stores.STORE_A, "Overview Low Greens", 5, { price: 3 }),
    A4: buildProduct(stores.STORE_A, "Overview Boundary Stock", 10, {
      price: 4,
    }),
    A5: buildProduct(stores.STORE_A, "Overview Plenty Stock", 11, {
      price: 5,
    }),
    B1: buildProduct(stores.STORE_B, "Overview Bread", 3, { price: 99 }),
    B2: buildProduct(stores.STORE_B, "Overview Sold Out", 0, { price: 7 }),
  };

  for (const [key, doc] of Object.entries(productDocs)) {
    const result = await db.collection("products").insertOne(doc);
    createdProductIds.push(result.insertedId);
    products[key] = { ...doc, _id: result.insertedId };
  }

  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);

  const orderDocs = {
    pendingEarly: buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 2)],
      totalAmount: 4,
      createdAt: new Date("2026-03-01T10:00:00.000Z"),
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
    }),
    deliveredSold: buildOrder({
      items: [snapshotItem(products.A3, stores.STORE_A, 4)],
      totalAmount: 12,
      createdAt: new Date("2026-03-02T10:00:00.000Z"),
      orderStatus: "DELIVERED",
      paymentStatus: "PAID",
    }),
    mixed: buildOrder({
      items: [
        snapshotItem(products.A1, stores.STORE_A, 2),
        snapshotItem(products.B1, stores.STORE_B, 1),
      ],
      totalAmount: 105.5,
      createdAt: new Date("2026-03-03T10:00:00.000Z"),
      orderStatus: "PROCESSING",
      paymentStatus: "PAID",
      storeStatuses: {
        [storeAKey]: "DELIVERED",
        [storeBKey]: "PROCESSING",
      },
    }),
    legacyDelivered: buildOrder({
      items: [legacyItem(products.A3, 2)],
      totalAmount: 6,
      createdAt: new Date("2026-03-04T10:00:00.000Z"),
      orderStatus: "DELIVERED",
      paymentStatus: "PAID",
    }),
    cancelled: buildOrder({
      items: [snapshotItem(products.A4, 25)],
      totalAmount: 100,
      createdAt: new Date("2026-03-05T10:00:00.000Z"),
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
    }),
    pendingRecent: buildOrder({
      items: [snapshotItem(products.A5, 2)],
      totalAmount: 10,
      createdAt: new Date("2026-03-06T10:00:00.000Z"),
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
    }),
    storeBOnly: buildOrder({
      items: [snapshotItem(products.B2, stores.STORE_B, 2)],
      totalAmount: 14,
      createdAt: new Date("2026-03-07T10:00:00.000Z"),
      orderStatus: "DELIVERED",
      paymentStatus: "PAID",
    }),
    unknownStore: buildOrder({
      items: [
        {
          productId: new ObjectId(),
          name: "Overview Unknown Item",
          price: 7,
          quantity: 1,
          subtotal: 7,
        },
      ],
      totalAmount: 7,
      createdAt: new Date("2026-03-08T10:00:00.000Z"),
      orderStatus: "DELIVERED",
      paymentStatus: "PAID",
    }),
  };

  for (const [key, doc] of Object.entries(orderDocs)) {
    const result = await db.collection("orders").insertOne(doc);
    createdOrderIds.push(result.insertedId);
    orders[key] = { ...doc, _id: result.insertedId };
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db.collection("orders").deleteMany({ _id: { $in: createdOrderIds } });
  }
  if (createdProductIds.length > 0) {
    await db
      .collection("products")
      .deleteMany({ _id: { $in: createdProductIds } });
  }
  if (createdStoreIds.length > 0) {
    await db.collection("stores").deleteMany({ _id: { $in: createdStoreIds } });
  }
  if (createdUserIds.length > 0) {
    await db.collection("user").deleteMany({ _id: { $in: createdUserIds } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  if (jwksServer) {
    await new Promise((resolve) => jwksServer.close(resolve));
  }
  await client.close();
});

test("returns store-scoped product, order, sales, and recent order statistics", async () => {
  const { status, payload } = await getOverview(tokens.MANAGER_A);
  assert.equal(status, 200);
  assert.equal(payload.success, true);

  const data = payload.data;
  assert.equal(data.totalProducts, 5);
  assert.equal(data.availableProducts, 4);
  assert.equal(data.lowStockProducts, 2);
  assert.equal(data.outOfStockProducts, 1);

  assert.equal(data.totalOrders, 6);
  assert.equal(data.pendingOrders, 2);
  assert.equal(data.completedOrders, 3);
  assert.equal(data.totalSales, 22);

  assert.deepEqual(data.stats, {
    totalProducts: 5,
    availableProducts: 4,
    lowStockProducts: 2,
    outOfStockProducts: 1,
    totalOrders: 6,
    pendingOrders: 2,
    completedOrders: 3,
    totalSales: 22,
  });

  assert.equal(data.recentOrders.length, 5);
  assert.deepEqual(
    data.recentOrders.map((order) => order._id),
    [
      String(orders.pendingRecent._id),
      String(orders.cancelled._id),
      String(orders.legacyDelivered._id),
      String(orders.mixed._id),
      String(orders.deliveredSold._id),
    ]
  );
});

test("isolates another store's products, orders, and sales", async () => {
  const { status, payload } = await getOverview(tokens.MANAGER_B);
  assert.equal(status, 200);

  const data = payload.data;
  assert.equal(data.totalProducts, 2);
  assert.equal(data.availableProducts, 1);
  assert.equal(data.lowStockProducts, 1);
  assert.equal(data.outOfStockProducts, 1);

  assert.equal(data.totalOrders, 2);
  assert.equal(data.pendingOrders, 0);
  assert.equal(data.completedOrders, 1);
  assert.equal(data.totalSales, 14 + 99);

  assert.deepEqual(
    data.recentOrders.map((order) => order._id),
    [String(orders.storeBOnly._id), String(orders.mixed._id)]
  );

  const serialized = JSON.stringify(data);
  assert.equal(serialized.includes("Overview Apples"), false);
  assert.equal(serialized.includes(String(stores.STORE_A._id)), false);
  assert.equal(serialized.includes(String(orders.deliveredSold._id)), false);
});

test("uses only the current store's items for mixed and legacy orders", async () => {
  const { status, payload } = await getOverview(tokens.MANAGER_A);
  assert.equal(status, 200);

  const mixed = payload.data.recentOrders.find(
    (order) => order._id === String(orders.mixed._id)
  );
  assert.ok(mixed);
  assert.equal(mixed.storeSubtotal, 4);
  assert.equal(mixed.orderStatus, "DELIVERED");
  assert.deepEqual(
    mixed.items.map((item) => ({ name: item.name, subtotal: item.subtotal })),
    [{ name: "Overview Apples", subtotal: 4 }]
  );
  assert.equal(JSON.stringify(mixed).includes("Overview Bread"), false);

  const legacy = payload.data.recentOrders.find(
    (order) => order._id === String(orders.legacyDelivered._id)
  );
  assert.ok(legacy);
  assert.equal(legacy.storeSubtotal, 6);
  assert.deepEqual(
    legacy.items.map((item) => ({ name: item.name, subtotal: item.subtotal })),
    [{ name: "Overview Low Greens", subtotal: 6 }]
  );

  const cancelled = payload.data.recentOrders.find(
    (order) => order._id === String(orders.cancelled._id)
  );
  assert.ok(cancelled);
  assert.equal(cancelled.orderStatus, "CANCELLED");
});

test("ignores frontend-supplied storeId and returns zeros for an empty store", async () => {
  const requestedOtherStore = await getOverview(
    tokens.MANAGER_A,
    `?storeId=${stores.STORE_B._id}`
  );
  assert.equal(requestedOtherStore.status, 200);
  assert.equal(requestedOtherStore.payload.data.totalSales, 22);
  assert.equal(requestedOtherStore.payload.data.totalOrders, 6);

  const empty = await getOverview(tokens.MANAGER_EMPTY);
  assert.equal(empty.status, 200);
  assert.equal(empty.payload.data.totalProducts, 0);
  assert.equal(empty.payload.data.availableProducts, 0);
  assert.equal(empty.payload.data.lowStockProducts, 0);
  assert.equal(empty.payload.data.outOfStockProducts, 0);
  assert.equal(empty.payload.data.totalOrders, 0);
  assert.equal(empty.payload.data.pendingOrders, 0);
  assert.equal(empty.payload.data.completedOrders, 0);
  assert.equal(empty.payload.data.totalSales, 0);
  assert.deepEqual(empty.payload.data.recentOrders, []);
});

test("requires authentication, STORE_MANAGER role, and an active assigned store", async () => {
  const noToken = await getOverview(null);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.success, false);

  for (const token of [tokens.CUSTOMER, tokens.ADMIN]) {
    const forbidden = await getOverview(token);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.payload.success, false);
  }

  for (const token of [
    tokens.MANAGER_NO_STORE,
    tokens.MANAGER_INACTIVE_STORE,
  ]) {
    const missingStore = await getOverview(token);
    assert.equal(missingStore.status, 409);
    assert.equal(missingStore.payload.success, false);
  }
});

test("shows CANCELLED after customer cancellation and ignores stale storeStatuses in analytics", async () => {
  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);
  const doc = buildOrder({
    items: [
      snapshotItem(products.A1, stores.STORE_A, 2),
      snapshotItem(products.B1, stores.STORE_B, 1),
    ],
    totalAmount: 103,
    createdAt: new Date("2026-03-20T10:00:00.000Z"),
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    storeStatuses: {
      [storeAKey]: "PROCESSING",
      [storeBKey]: "PENDING",
    },
  });

  const result = await db.collection("orders").insertOne(doc);
  createdOrderIds.push(result.insertedId);

  const cancelResponse = await fetch(
    `${apiBaseUrl}/api/v1/orders/${result.insertedId}/cancel`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${tokens.CUSTOMER}` },
    }
  );
  assert.equal(cancelResponse.status, 200);

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: result.insertedId });
  assert.equal(savedOrder.orderStatus, "CANCELLED");
  assert.deepEqual(savedOrder.storeStatuses, {
    [storeAKey]: "CANCELLED",
    [storeBKey]: "CANCELLED",
  });

  for (const token of [tokens.MANAGER_A, tokens.MANAGER_B]) {
    const { status, payload } = await getOverview(token);
    assert.equal(status, 200);

    const recentOrder = payload.data.recentOrders.find(
      (order) => order._id === String(result.insertedId)
    );
    assert.ok(recentOrder);
    assert.equal(recentOrder.orderStatus, "CANCELLED");
  }

  // Simulate legacy/stale per-store statuses on an overall cancelled paid order.
  await db.collection("orders").updateOne(
    { _id: result.insertedId },
    {
      $set: {
        orderStatus: "CANCELLED",
        paymentStatus: "PAID",
        storeStatuses: {
          [storeAKey]: "PROCESSING",
          [storeBKey]: "PENDING",
        },
      },
    }
  );

  const overviewA = await getOverview(tokens.MANAGER_A);
  assert.equal(overviewA.status, 200);
  const staleA = overviewA.payload.data.recentOrders.find(
    (order) => order._id === String(result.insertedId)
  );
  assert.ok(staleA);
  assert.equal(staleA.orderStatus, "CANCELLED");
  assert.equal(overviewA.payload.data.totalSales, 22);

  const overviewB = await getOverview(tokens.MANAGER_B);
  assert.equal(overviewB.status, 200);
  const staleB = overviewB.payload.data.recentOrders.find(
    (order) => order._id === String(result.insertedId)
  );
  assert.ok(staleB);
  assert.equal(staleB.orderStatus, "CANCELLED");
  assert.equal(overviewB.payload.data.totalSales, 113);
});

test("includes assigned store info, zero-filled orderStatusBreakdown, and zeroed dailySales for empty store", async () => {
  const { status, payload } = await getOverview(tokens.MANAGER_EMPTY);
  assert.equal(status, 200);

  const data = payload.data;
  assert.deepEqual(data.store, {
    id: String(stores.STORE_EMPTY._id),
    name: stores.STORE_EMPTY.name,
  });

  assert.equal(data.dailySales.length, 7);
  for (const day of data.dailySales) {
    assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(day.sales, 0);
    assert.equal(day.orders, 0);
  }

  assert.deepEqual(data.orderStatusBreakdown, [
    { status: "PENDING", count: 0 },
    { status: "CONFIRMED", count: 0 },
    { status: "PROCESSING", count: 0 },
    { status: "READY_FOR_PICKUP", count: 0 },
    { status: "OUT_FOR_DELIVERY", count: 0 },
    { status: "DELIVERED", count: 0 },
    { status: "CANCELLED", count: 0 },
  ]);
});

test("aggregates 7-day dailySales boundaries, status breakdown, and store isolation", async () => {
  const msPerDay = 24 * 60 * 60 * 1000;
  const now = new Date();
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  const sixDaysAgoStart = new Date(todayUtcMs - 6 * msPerDay);
  const sevenDaysAgoEnd = new Date(todayUtcMs - 6 * msPerDay - 1);
  const todayMidday = new Date(todayUtcMs + 12 * 60 * 60 * 1000);
  const tomorrowStart = new Date(todayUtcMs + msPerDay);

  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);

  const inserted = await db.collection("orders").insertMany([
    // Included: exact start of 7-day window (6 days ago 00:00:00.000Z), PAID, CONFIRMED
    buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 3)], // 3 * 2 = 6
      totalAmount: 6,
      createdAt: sixDaysAgoStart,
      orderStatus: "CONFIRMED",
      paymentStatus: "PAID",
    }),
    // Excluded from dailySales: 1ms before windowStart
    buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 5)], // 10
      totalAmount: 10,
      createdAt: sevenDaysAgoEnd,
      orderStatus: "DELIVERED",
      paymentStatus: "PAID",
    }),
    // Excluded from dailySales: tomorrow 00:00:00.000Z
    buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 2)], // 4
      totalAmount: 4,
      createdAt: tomorrowStart,
      orderStatus: "CONFIRMED",
      paymentStatus: "PAID",
    }),
    // Included today: mixed-store PAID order; Store A = 4, Store B = 99
    buildOrder({
      items: [
        snapshotItem(products.A1, stores.STORE_A, 2), // 4
        snapshotItem(products.B1, stores.STORE_B, 1), // 99
      ],
      totalAmount: 103,
      createdAt: todayMidday,
      orderStatus: "PENDING",
      paymentStatus: "PAID",
      storeStatuses: {
        [storeAKey]: "OUT_FOR_DELIVERY",
        [storeBKey]: "PROCESSING",
      },
    }),
    // Excluded from sales: UNPAID today
    buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 4)], // 8
      totalAmount: 8,
      createdAt: todayMidday,
      orderStatus: "READY_FOR_PICKUP",
      paymentStatus: "UNPAID",
    }),
    // Excluded from sales: PAID but CANCELLED today
    buildOrder({
      items: [snapshotItem(products.A1, stores.STORE_A, 1)], // 2
      totalAmount: 2,
      createdAt: todayMidday,
      orderStatus: "CANCELLED",
      paymentStatus: "PAID",
    }),
  ]);

  createdOrderIds.push(...Object.values(inserted.insertedIds));

  const overviewA = await getOverview(tokens.MANAGER_A);
  assert.equal(overviewA.status, 200);
  const dataA = overviewA.payload.data;

  assert.deepEqual(dataA.store, {
    id: storeAKey,
    name: stores.STORE_A.name,
  });

  const sixDaysAgoKey = sixDaysAgoStart.toISOString().slice(0, 10);
  const todayKey = todayMidday.toISOString().slice(0, 10);
  assert.equal(dataA.dailySales.length, 7);
  assert.equal(dataA.dailySales[0].date, sixDaysAgoKey);
  assert.equal(dataA.dailySales[0].sales, 6);
  assert.equal(dataA.dailySales[0].orders, 1);
  assert.equal(dataA.dailySales[6].date, todayKey);
  assert.equal(dataA.dailySales[6].sales, 4);
  assert.equal(dataA.dailySales[6].orders, 1);
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(dataA.dailySales[i].sales, 0);
    assert.equal(dataA.dailySales[i].orders, 0);
  }

  const breakdownMapA = new Map(
    dataA.orderStatusBreakdown.map((entry) => [entry.status, entry.count])
  );
  assert.equal(breakdownMapA.get("CONFIRMED"), 2);
  assert.equal(breakdownMapA.get("OUT_FOR_DELIVERY"), 1);
  assert.equal(breakdownMapA.get("READY_FOR_PICKUP"), 1);
  assert.equal(breakdownMapA.get("CANCELLED"), 3);

  const overviewB = await getOverview(tokens.MANAGER_B);
  assert.equal(overviewB.status, 200);
  const dataB = overviewB.payload.data;
  assert.deepEqual(dataB.store, {
    id: storeBKey,
    name: stores.STORE_B.name,
  });
  assert.equal(dataB.dailySales[0].sales, 0);
  assert.equal(dataB.dailySales[6].sales, 99);
  assert.equal(dataB.dailySales[6].orders, 1);

  const breakdownMapB = new Map(
    dataB.orderStatusBreakdown.map((entry) => [entry.status, entry.count])
  );
  assert.equal(breakdownMapB.get("PROCESSING"), 2);
});
