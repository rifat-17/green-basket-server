import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://store-orders-test.local";
const AUDIENCE = "store-orders-test.local";
const TEST_PREFIX = "store-orders-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "store-orders-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function getStoreOrders(token, query = "") {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(
    `${apiBaseUrl}/api/v1/orders/store-orders${query}`,
    { headers }
  );
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function buildOrder({ userId, items, totalAmount, createdAt, ...overrides }) {
  return {
    userId: new ObjectId(userId),
    deliveryInfo: {
      customerName: "Store Orders Customer",
      contactNumber: "555-0199",
      address: "42 Market Street",
    },
    items,
    totalAmount,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt,
    updatedAt: createdAt,
    ...overrides,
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
    kid: "store-orders-test-key",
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
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["CUSTOMER", "CUSTOMER"],
    ["ADMIN", "ADMIN"],
  ]) {
    const doc = {
      name: `Store Orders ${key}`,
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

  for (const [key, storeKey, name, price] of [
    ["A1", "STORE_A", "Organic Apples", 2],
    ["A2", "STORE_A", "Fresh Carrots", 1.5],
    ["B1", "STORE_B", "Baker Bread", 3],
  ]) {
    const doc = {
      name,
      description: `${name} description`,
      categoryId: new ObjectId(),
      categoryName: "Test Category",
      storeId: stores[storeKey]._id,
      storeName: stores[storeKey].name,
      imageUrl: "https://placehold.co/600x400?text=test",
      imagePublicId: `test/product-${key}`,
      price,
      discountedPrice: null,
      unit: "1 kg",
      stockQuantity: 20,
      availability: true,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("products").insertOne(doc);
    createdProductIds.push(result.insertedId);
    products[key] = { ...doc, _id: result.insertedId };
  }

  const orderDocs = {
    snapshotA: buildOrder({
      userId: users.CUSTOMER,
      createdAt: new Date("2026-03-01T10:00:00.000Z"),
      totalAmount: 4,
      paymentStatus: "PAID",
      orderStatus: "CONFIRMED",
      items: [
        {
          productId: products.A1._id,
          name: "Organic Apples",
          storeId: stores.STORE_A._id,
          storeName: stores.STORE_A.name,
          price: 2,
          quantity: 2,
          subtotal: 4,
        },
      ],
    }),
    legacyA: buildOrder({
      userId: users.CUSTOMER,
      createdAt: new Date("2026-03-02T10:00:00.000Z"),
      totalAmount: 3,
      items: [
        {
          productId: products.A2._id,
          name: "Fresh Carrots",
          price: 1.5,
          quantity: 2,
          subtotal: 3,
        },
      ],
    }),
    mixed: buildOrder({
      userId: users.CUSTOMER,
      createdAt: new Date("2026-03-03T10:00:00.000Z"),
      totalAmount: 105,
      paymentStatus: "PAID",
      orderStatus: "CONFIRMED",
      items: [
        {
          productId: products.A1._id,
          name: "Organic Apples",
          storeId: stores.STORE_A._id,
          storeName: stores.STORE_A.name,
          price: 2,
          quantity: 2,
          subtotal: 4,
        },
        {
          productId: products.B1._id,
          name: "Baker Bread Secret",
          storeId: stores.STORE_B._id,
          storeName: stores.STORE_B.name,
          price: 99,
          quantity: 1,
          subtotal: 99,
        },
        {
          productId: products.A2._id,
          name: "Fresh Carrots",
          price: 1.5,
          quantity: 1,
          subtotal: 1.5,
        },
      ],
    }),
    snapshotB: buildOrder({
      userId: users.CUSTOMER,
      createdAt: new Date("2026-03-04T10:00:00.000Z"),
      totalAmount: 3,
      items: [
        {
          productId: products.B1._id,
          name: "Baker Bread",
          storeId: stores.STORE_B._id,
          storeName: stores.STORE_B.name,
          price: 3,
          quantity: 1,
          subtotal: 3,
        },
      ],
    }),
    unknownStore: buildOrder({
      userId: users.CUSTOMER,
      createdAt: new Date("2026-03-05T10:00:00.000Z"),
      totalAmount: 7,
      items: [
        {
          productId: new ObjectId(),
          name: "Unattributed Legacy Item",
          price: 7,
          quantity: 1,
          subtotal: 7,
        },
      ],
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

test("manager sees only their store's orders and another manager cannot access them", async () => {
  const managerA = await getStoreOrders(tokens.MANAGER_A);
  assert.equal(managerA.status, 200);
  assert.equal(managerA.payload.success, true);

  const managerAIds = managerA.payload.data.orders.map((order) => order._id);
  assert.deepEqual(managerAIds, [
    String(orders.mixed._id),
    String(orders.legacyA._id),
    String(orders.snapshotA._id),
  ]);
  assert.equal(managerAIds.includes(String(orders.snapshotB._id)), false);
  assert.equal(managerAIds.includes(String(orders.unknownStore._id)), false);

  const managerB = await getStoreOrders(tokens.MANAGER_B);
  assert.equal(managerB.status, 200);
  assert.equal(managerB.payload.success, true);

  const managerBIds = managerB.payload.data.orders.map((order) => order._id);
  assert.deepEqual(managerBIds, [
    String(orders.snapshotB._id),
    String(orders.mixed._id),
  ]);
  assert.equal(managerBIds.includes(String(orders.snapshotA._id)), false);
  assert.equal(managerBIds.includes(String(orders.legacyA._id)), false);

  const mixedForB = managerB.payload.data.orders.find(
    (order) => order._id === String(orders.mixed._id)
  );
  assert.ok(mixedForB);
  assert.equal(mixedForB.items.length, 1);
  assert.equal(mixedForB.items[0].name, "Baker Bread Secret");
  assert.equal(mixedForB.storeSubtotal, 99);
});

test("legacy orders without storeId resolve ownership from their product records", async () => {
  const { status, payload } = await getStoreOrders(tokens.MANAGER_A);
  assert.equal(status, 200);

  const legacyOrder = payload.data.orders.find(
    (order) => order._id === String(orders.legacyA._id)
  );
  assert.ok(legacyOrder);
  assert.equal(legacyOrder.customerName, "Store Orders Customer");
  assert.equal(legacyOrder.createdAt, "2026-03-02T10:00:00.000Z");
  assert.equal(legacyOrder.paymentStatus, "UNPAID");
  assert.equal(legacyOrder.orderStatus, "PENDING");
  assert.equal(legacyOrder.storeSubtotal, 3);
  assert.deepEqual(
    legacyOrder.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      subtotal: item.subtotal,
    })),
    [{ name: "Fresh Carrots", quantity: 2, subtotal: 3 }]
  );
});

test("mixed-store orders expose only the manager's items and store-specific subtotal", async () => {
  const { status, payload } = await getStoreOrders(tokens.MANAGER_A);
  assert.equal(status, 200);

  const mixedOrder = payload.data.orders.find(
    (order) => order._id === String(orders.mixed._id)
  );
  assert.ok(mixedOrder);
  assert.equal(mixedOrder.storeSubtotal, 5.5);
  assert.deepEqual(
    mixedOrder.items.map((item) => item.name),
    ["Organic Apples", "Fresh Carrots"]
  );
  assert.equal(JSON.stringify(mixedOrder).includes("Baker Bread Secret"), false);
  assert.equal(JSON.stringify(mixedOrder).includes(String(stores.STORE_B._id)), false);
  assert.equal(JSON.stringify(mixedOrder).includes(TEST_PREFIX + "Store B"), false);
});

test("frontend-supplied storeId cannot change access", async () => {
  const managerA = await getStoreOrders(
    tokens.MANAGER_A,
    `?storeId=${stores.STORE_B._id}`
  );
  assert.equal(managerA.status, 200);

  const managerAIds = managerA.payload.data.orders.map((order) => order._id);
  assert.equal(managerAIds.includes(String(orders.snapshotB._id)), false);
  assert.equal(managerAIds.includes(String(orders.snapshotA._id)), true);

  for (const order of managerA.payload.data.orders) {
    for (const item of order.items) {
      assert.notEqual(item.name, "Baker Bread");
      assert.notEqual(item.name, "Baker Bread Secret");
    }
  }

  const managerB = await getStoreOrders(
    tokens.MANAGER_B,
    `?storeId=${stores.STORE_A._id}`
  );
  assert.equal(managerB.status, 200);

  const managerBIds = managerB.payload.data.orders.map((order) => order._id);
  assert.equal(managerBIds.includes(String(orders.snapshotA._id)), false);
  assert.equal(managerBIds.includes(String(orders.legacyA._id)), false);
  assert.equal(managerBIds.includes(String(orders.snapshotB._id)), true);
});

test("supports pagination and rejects invalid pagination parameters", async () => {
  const pageOne = await getStoreOrders(tokens.MANAGER_A, "?page=1&limit=2");
  assert.equal(pageOne.status, 200);
  assert.deepEqual(
    pageOne.payload.data.orders.map((order) => order._id),
    [String(orders.mixed._id), String(orders.legacyA._id)]
  );
  assert.deepEqual(pageOne.payload.data.pagination, {
    page: 1,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const pageTwo = await getStoreOrders(tokens.MANAGER_A, "?page=2&limit=2");
  assert.equal(pageTwo.status, 200);
  assert.deepEqual(
    pageTwo.payload.data.orders.map((order) => order._id),
    [String(orders.snapshotA._id)]
  );
  assert.equal(pageTwo.payload.data.pagination.hasNextPage, false);
  assert.equal(pageTwo.payload.data.pagination.hasPreviousPage, true);

  for (const query of ["?page=0", "?limit=abc"]) {
    const invalid = await getStoreOrders(tokens.MANAGER_A, query);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.success, false);
  }
});

test("requires authentication and the STORE_MANAGER role", async () => {
  const noToken = await getStoreOrders(null);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.success, false);

  for (const token of [tokens.CUSTOMER, tokens.ADMIN]) {
    const result = await getStoreOrders(token);
    assert.equal(result.status, 403);
    assert.equal(result.payload.success, false);
  }
});

test("handles missing or inactive assigned stores safely", async () => {
  for (const token of [tokens.MANAGER_NO_STORE, tokens.MANAGER_INACTIVE_STORE]) {
    const { status, payload } = await getStoreOrders(token);
    assert.equal(status, 409);
    assert.equal(payload.success, false);
    assert.match(payload.message, /active store/i);
  }
});

test("shows CANCELLED after customer cancellation and ignores stale storeStatuses", async () => {
  const storeAKey = String(stores.STORE_A._id);
  const storeBKey = String(stores.STORE_B._id);
  const doc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-20T10:00:00.000Z"),
    totalAmount: 103,
    items: [
      {
        productId: products.A1._id,
        name: "Organic Apples",
        storeId: stores.STORE_A._id,
        storeName: stores.STORE_A.name,
        price: 2,
        quantity: 2,
        subtotal: 4,
      },
      {
        productId: products.B1._id,
        name: "Baker Bread",
        storeId: stores.STORE_B._id,
        storeName: stores.STORE_B.name,
        price: 99,
        quantity: 1,
        subtotal: 99,
      },
    ],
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

  // Simulate legacy/stale per-store statuses on an overall cancelled order.
  await db.collection("orders").updateOne(
    { _id: result.insertedId },
    {
      $set: {
        storeStatuses: {
          [storeAKey]: "PROCESSING",
          [storeBKey]: "PENDING",
        },
      },
    }
  );

  for (const token of [tokens.MANAGER_A, tokens.MANAGER_B]) {
    const { status, payload } = await getStoreOrders(token);
    assert.equal(status, 200);

    const order = payload.data.orders.find(
      (entry) => entry._id === String(result.insertedId)
    );
    assert.ok(order);
    assert.equal(order.orderStatus, "CANCELLED");
  }
});

test("returns deliveryInfo and paidAt for store orders and handles missing legacy fields", async () => {
  const paidAt = new Date("2026-03-06T12:30:00.000Z");
  const paidOrderDoc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-06T12:00:00.000Z"),
    paidAt,
    paymentStatus: "PAID",
    orderStatus: "CONFIRMED",
    totalAmount: 4,
    deliveryInfo: {
      customerName: "  Alice Green  ",
      contactNumber: " 01712345678 ",
      address: " 12 Orchard Lane ",
    },
    items: [
      {
        productId: products.A1._id,
        name: "Organic Apples",
        storeId: stores.STORE_A._id,
        storeName: stores.STORE_A.name,
        price: 2,
        quantity: 2,
        subtotal: 4,
      },
    ],
  });

  const legacyOrderDoc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-06T11:00:00.000Z"),
    totalAmount: 2,
    deliveryInfo: {
      customerName: "Legacy Customer",
    },
    items: [
      {
        productId: products.A1._id,
        name: "Organic Apples",
        storeId: stores.STORE_A._id,
        storeName: stores.STORE_A.name,
        price: 2,
        quantity: 1,
        subtotal: 2,
      },
    ],
  });

  const [paidInsert, legacyInsert] = await Promise.all([
    db.collection("orders").insertOne(paidOrderDoc),
    db.collection("orders").insertOne(legacyOrderDoc),
  ]);
  createdOrderIds.push(paidInsert.insertedId, legacyInsert.insertedId);

  const { status, payload } = await getStoreOrders(tokens.MANAGER_A, "?limit=20");
  assert.equal(status, 200);

  const paidOrder = payload.data.orders.find(
    (entry) => entry._id === String(paidInsert.insertedId)
  );
  assert.ok(paidOrder);
  assert.equal(paidOrder.customerName, "Alice Green");
  assert.deepEqual(paidOrder.deliveryInfo, {
    customerName: "Alice Green",
    contactNumber: "01712345678",
    address: "12 Orchard Lane",
  });
  assert.equal(paidOrder.paidAt, paidAt.toISOString());

  const legacyOrder = payload.data.orders.find(
    (entry) => entry._id === String(legacyInsert.insertedId)
  );
  assert.ok(legacyOrder);
  assert.deepEqual(legacyOrder.deliveryInfo, {
    customerName: "Legacy Customer",
    contactNumber: null,
    address: null,
  });
  assert.equal(legacyOrder.paidAt, null);
});

test("returns paymentMethod for Stripe, COD, and legacy store orders", async () => {
  const buildStoreItem = () => [
    {
      productId: products.A1._id,
      name: "Organic Apples",
      storeId: stores.STORE_A._id,
      storeName: stores.STORE_A.name,
      price: 2,
      quantity: 1,
      subtotal: 2,
    },
  ];

  const stripeOrderDoc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-07T10:00:00.000Z"),
    totalAmount: 2,
    paymentMethod: "STRIPE",
    paymentStatus: "PAID",
    orderStatus: "CONFIRMED",
    items: buildStoreItem(),
  });
  const codOrderDoc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-07T09:00:00.000Z"),
    totalAmount: 2,
    paymentMethod: "CASH_ON_DELIVERY",
    paymentStatus: "UNPAID",
    orderStatus: "CONFIRMED",
    items: buildStoreItem(),
  });
  const legacyOrderDoc = buildOrder({
    userId: users.CUSTOMER,
    createdAt: new Date("2026-03-07T08:00:00.000Z"),
    totalAmount: 2,
    paymentStatus: "PAID",
    orderStatus: "CONFIRMED",
    items: buildStoreItem(),
  });

  const [stripeInsert, codInsert, legacyInsert] = await Promise.all([
    db.collection("orders").insertOne(stripeOrderDoc),
    db.collection("orders").insertOne(codOrderDoc),
    db.collection("orders").insertOne(legacyOrderDoc),
  ]);
  createdOrderIds.push(
    stripeInsert.insertedId,
    codInsert.insertedId,
    legacyInsert.insertedId
  );

  const { status, payload } = await getStoreOrders(
    tokens.MANAGER_A,
    "?limit=50"
  );
  assert.equal(status, 200);

  const findOrder = (id) =>
    payload.data.orders.find((entry) => entry._id === String(id));

  const stripeOrder = findOrder(stripeInsert.insertedId);
  const codOrder = findOrder(codInsert.insertedId);
  const legacyOrder = findOrder(legacyInsert.insertedId);

  assert.ok(stripeOrder);
  assert.ok(codOrder);
  assert.ok(legacyOrder);

  assert.equal(stripeOrder.paymentMethod, "STRIPE");
  assert.equal(stripeOrder.paymentStatus, "PAID");
  assert.equal(codOrder.paymentMethod, "CASH_ON_DELIVERY");
  assert.equal(codOrder.paymentStatus, "UNPAID");
  assert.equal(legacyOrder.paymentMethod, null);
  assert.equal(legacyOrder.paymentStatus, "PAID");

  for (const order of [stripeOrder, codOrder, legacyOrder]) {
    assert.equal(order.storeSubtotal, 2);
    assert.equal(order.orderStatus, "CONFIRMED");
    assert.ok(Array.isArray(order.items));
    assert.equal(order.items.length, 1);
  }
});
