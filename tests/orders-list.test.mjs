import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://orders-list-test.local";
const AUDIENCE = "orders-list-test.local";
const TEST_PREFIX = "orders-list-test-";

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
const createdUserIds = [];
const createdOrderIds = [];
const createdProductIds = [];
const createdCartUserIds = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "orders-list-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function fetchOrders(token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/orders`, { headers });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function createOrderViaApi(token, body) {
  const response = await fetch(`${apiBaseUrl}/api/v1/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function buildOrder(overrides = {}) {
  const now = new Date();
  return {
    userId: new ObjectId(users.customerA),
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
    items: [],
    totalAmount: 10,
    orderStatus: "PENDING",
    paymentStatus: "UNPAID",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

before(async () => {
  await connectToMongoDB();

  const { publicKey, privateKey: priv } = await generateKeyPair("EdDSA");
  privateKey = priv;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "orders-list-test-key";
  publicJwk.alg = "EdDSA";
  publicJwk.use = "sig";

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksAddr = jwksServer.address();

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksAddr.port}`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiAddr = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

  const now = new Date();
  const userDocs = [
    {
      name: "Orders List Customer A",
      email: `${TEST_PREFIX}customer-a@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Orders List Customer B",
      email: `${TEST_PREFIX}customer-b@example.com`,
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Orders List Manager",
      email: `${TEST_PREFIX}manager@example.com`,
      role: "STORE_MANAGER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Orders List Admin",
      email: `${TEST_PREFIX}admin@example.com`,
      role: "ADMIN",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
  ];

  const insertResult = await db.collection("user").insertMany(userDocs);
  const [customerAId, customerBId, managerId, adminId] = Object.values(
    insertResult.insertedIds
  );

  createdUserIds.push(customerAId, customerBId, managerId, adminId);
  users.customerA = String(customerAId);
  users.customerB = String(customerBId);
  users.manager = String(managerId);
  users.admin = String(adminId);

  tokens.customerA = await signToken(users.customerA);
  tokens.customerB = await signToken(users.customerB);
  tokens.manager = await signToken(users.manager);
  tokens.admin = await signToken(users.admin);
});

after(async () => {
  if (createdOrderIds.length > 0) {
    await db
      .collection("orders")
      .deleteMany({ _id: { $in: createdOrderIds } });
  }
  if (createdProductIds.length > 0) {
    await db
      .collection("products")
      .deleteMany({ _id: { $in: createdProductIds } });
  }
  if (createdCartUserIds.length > 0) {
    await db
      .collection("carts")
      .deleteMany({ userId: { $in: createdCartUserIds } });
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

test("rejects unauthenticated requests with 401", async () => {
  const { status, payload } = await fetchOrders();
  assert.equal(status, 401);
  assert.equal(payload.success, false);
});

test("rejects non-CUSTOMER roles with 403", async () => {
  const managerResult = await fetchOrders(tokens.manager);
  assert.equal(managerResult.status, 403);
  assert.equal(managerResult.payload.success, false);

  const adminResult = await fetchOrders(tokens.admin);
  assert.equal(adminResult.status, 403);
  assert.equal(adminResult.payload.success, false);
});

test("returns only the authenticated customer's orders", async () => {
  const customerBObjectId = new ObjectId(users.customerB);
  const inserted = await db.collection("orders").insertMany([
    buildOrder({ totalAmount: 11 }),
    buildOrder({ userId: customerBObjectId, totalAmount: 99 }),
  ]);
  const [ownOrderId, otherOrderId] = Object.values(inserted.insertedIds);
  createdOrderIds.push(ownOrderId, otherOrderId);

  const { status, payload } = await fetchOrders(tokens.customerA);

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(Array.isArray(payload.data), true);
  assert.deepEqual(
    payload.data.map((order) => order._id),
    [String(ownOrderId)]
  );

  const customerBResult = await fetchOrders(tokens.customerB);
  assert.equal(customerBResult.status, 200);
  assert.deepEqual(
    customerBResult.payload.data.map((order) => order._id),
    [String(otherOrderId)]
  );
});

test("sorts orders newest first by createdAt", async () => {
  const olderId = new ObjectId();
  const middleId = new ObjectId();
  const newestId = new ObjectId();

  await db.collection("orders").insertMany([
    {
      _id: olderId,
      ...buildOrder({ createdAt: new Date("2026-01-01T10:00:00.000Z") }),
    },
    {
      _id: newestId,
      ...buildOrder({ createdAt: new Date("2026-03-01T10:00:00.000Z") }),
    },
    {
      _id: middleId,
      ...buildOrder({ createdAt: new Date("2026-02-01T10:00:00.000Z") }),
    },
  ]);
  createdOrderIds.push(olderId, middleId, newestId);

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);

  const ids = payload.data.map((order) => String(order._id));
  assert.ok(ids.indexOf(String(newestId)) < ids.indexOf(String(middleId)));
  assert.ok(ids.indexOf(String(middleId)) < ids.indexOf(String(olderId)));
});

test("returns the expected response fields", async () => {
  const createdAt = new Date("2026-12-20T10:00:00.000Z");
  const paidAt = new Date("2026-12-20T10:01:00.000Z");
  const productId = new ObjectId();
  const storeId = new ObjectId();
  createdProductIds.push(productId);
  await db.collection("products").insertOne({
    _id: productId,
    name: "Bananas",
    storeId,
    storeName: "Fresh Farm Store",
    price: 2,
    stockQuantity: 10,
    availability: true,
  });

  const insertResult = await db.collection("orders").insertOne(
    buildOrder({
      createdAt,
      updatedAt: createdAt,
      totalAmount: 7.5,
      orderStatus: "CONFIRMED",
      paymentStatus: "PAID",
      paidAt,
      stripeSessionId: "cs_test_secret",
      stripePaymentIntentId: "pi_test_secret",
      deliveryInfo: {
        customerName: "Customer A",
        contactNumber: "555-0101",
        address: "123 Pine St",
      },
      items: [
        {
          productId,
          name: "Bananas",
          price: 2.5,
          quantity: 3,
          subtotal: 7.5,
        },
      ],
    })
  );
  createdOrderIds.push(insertResult.insertedId);

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);
  assert.equal(payload.message, "Orders retrieved successfully");

  const order = payload.data.find(
    (entry) => String(entry._id) === String(insertResult.insertedId)
  );
  assert.ok(order);

  assert.deepEqual(Object.keys(order).sort(), [
    "_id",
    "createdAt",
    "deliveryInfo",
    "items",
    "orderStatus",
    "paidAt",
    "paymentMethod",
    "paymentStatus",
    "storeStatuses",
    "stripeSessionId",
    "totalAmount",
  ]);
  assert.equal(order._id, String(insertResult.insertedId));
  assert.equal(order.createdAt, createdAt.toISOString());
  assert.equal(order.paidAt, paidAt.toISOString());
  assert.equal(order.paymentMethod, null);
  assert.equal(order.stripeSessionId, "cs_test_secret");
  assert.deepEqual(order.deliveryInfo, {
    customerName: "Customer A",
    contactNumber: "555-0101",
    address: "123 Pine St",
  });
  assert.equal(order.totalAmount, 7.5);
  assert.equal(order.paymentStatus, "PAID");
  assert.equal(order.orderStatus, "CONFIRMED");
  assert.equal(order.items.length, 1);
  assert.deepEqual(Object.keys(order.items[0]).sort(), [
    "name",
    "price",
    "quantity",
    "storeId",
    "storeName",
    "storeStatus",
    "subtotal",
  ]);
  assert.equal(order.items[0].name, "Bananas");
  assert.equal(order.items[0].price, 2.5);
  assert.equal(order.items[0].quantity, 3);
  assert.equal(order.items[0].subtotal, 7.5);
  assert.equal(String(order.items[0].storeId), String(storeId));
  assert.equal(order.items[0].storeName, "Fresh Farm Store");
  assert.equal(order.items[0].storeStatus, "CONFIRMED");
  assert.deepEqual(order.storeStatuses, [
    {
      storeId: String(storeId),
      storeName: "Fresh Farm Store",
      status: "CONFIRMED",
    },
  ]);
  assert.equal(JSON.stringify(order).includes("pi_test_secret"), false);

  const withoutSessionInsert = await db.collection("orders").insertOne(
    buildOrder({
      createdAt: new Date("2026-12-20T09:00:00.000Z"),
      updatedAt: new Date("2026-12-20T09:00:00.000Z"),
      totalAmount: 5,
      items: [],
    })
  );
  createdOrderIds.push(withoutSessionInsert.insertedId);

  const { status: listStatus, payload: listPayload } = await fetchOrders(
    tokens.customerA
  );
  assert.equal(listStatus, 200);
  const withoutSessionOrder = listPayload.data.find(
    (entry) => String(entry._id) === String(withoutSessionInsert.insertedId)
  );
  assert.ok(withoutSessionOrder);
  assert.equal(withoutSessionOrder.stripeSessionId, null);
});

test("enriches older order items without storeName from products and keeps snapshot values", async () => {
  const existingProductId = new ObjectId();
  const missingProductId = new ObjectId();
  const existingStoreId = new ObjectId();
  createdProductIds.push(existingProductId);

  await db.collection("products").insertOne({
    _id: existingProductId,
    name: "Carrots",
    storeId: existingStoreId,
    storeName: "Green Valley Market",
    price: 1.5,
    stockQuantity: 20,
    availability: true,
  });

  const insertResult = await db.collection("orders").insertOne(
    buildOrder({
      items: [
        { productId: existingProductId, name: "Carrots", price: 1.5, quantity: 2, subtotal: 3 },
        { productId: missingProductId, name: "Legacy Item", price: 1, quantity: 1, subtotal: 1 },
        {
          productId: existingProductId,
          name: "Snapshotted Item",
          storeName: "Original Store Snapshot",
          price: 1,
          quantity: 1,
          subtotal: 1,
        },
      ],
    })
  );
  createdOrderIds.push(insertResult.insertedId);

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);

  const order = payload.data.find(
    (entry) => String(entry._id) === String(insertResult.insertedId)
  );
  assert.ok(order);
  assert.deepEqual(order.items, [
    {
      name: "Carrots",
      price: 1.5,
      quantity: 2,
      subtotal: 3,
      storeId: String(existingStoreId),
      storeName: "Green Valley Market",
      storeStatus: "PENDING",
    },
    {
      name: "Legacy Item",
      price: 1,
      quantity: 1,
      subtotal: 1,
      storeId: null,
      storeName: null,
      storeStatus: "PENDING",
    },
    {
      name: "Snapshotted Item",
      price: 1,
      quantity: 1,
      subtotal: 1,
      storeId: String(existingStoreId),
      storeName: "Original Store Snapshot",
      storeStatus: "PENDING",
    },
  ]);
  assert.deepEqual(order.storeStatuses, [
    {
      storeId: String(existingStoreId),
      storeName: "Green Valley Market",
      status: "PENDING",
    },
    {
      storeId: null,
      storeName: null,
      status: "PENDING",
    },
  ]);
});

test("new orders snapshot storeId and storeName on items from product data and ignore frontend storeId", async () => {
  const productId = new ObjectId();
  const realStoreId = new ObjectId();
  const spoofedStoreId = new ObjectId();
  createdProductIds.push(productId);
  const customerObjectId = new ObjectId(users.customerA);

  await db.collection("products").insertOne({
    _id: productId,
    name: "Milk",
    storeId: realStoreId,
    storeName: "Dairy Delight",
    price: 4,
    stockQuantity: 10,
    availability: true,
  });
  const now = new Date();
  await db.collection("carts").deleteMany({ userId: customerObjectId });
  await db.collection("carts").insertOne({
    userId: customerObjectId,
    items: [{ productId, quantity: 2 }],
    createdAt: now,
    updatedAt: now,
  });
  createdCartUserIds.push(customerObjectId);

  const createResult = await createOrderViaApi(tokens.customerA, {
    storeId: String(spoofedStoreId),
    items: [{ productId: String(productId), storeId: String(spoofedStoreId), quantity: 2 }],
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
  });
  assert.equal(createResult.status, 201);
  createdOrderIds.push(new ObjectId(createResult.payload.data._id));

  assert.equal(
    String(createResult.payload.data.items[0].storeId),
    String(realStoreId)
  );

  const savedOrder = await db
    .collection("orders")
    .findOne({ _id: new ObjectId(createResult.payload.data._id) });
  assert.equal(String(savedOrder.items[0].storeId), String(realStoreId));
  assert.equal(savedOrder.items[0].storeName, "Dairy Delight");

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);
  const listedOrder = payload.data.find(
    (entry) => entry._id === createResult.payload.data._id
  );
  assert.ok(listedOrder);
  assert.deepEqual(listedOrder.items, [
    {
      name: "Milk",
      price: 4,
      quantity: 2,
      subtotal: 8,
      storeId: String(realStoreId),
      storeName: "Dairy Delight",
      storeStatus: "PENDING",
    },
  ]);
  assert.deepEqual(listedOrder.storeStatuses, [
    {
      storeId: String(realStoreId),
      storeName: "Dairy Delight",
      status: "PENDING",
    },
  ]);
});

test("rejects order creation when product storeId is missing or invalid", async () => {
  const productId = new ObjectId();
  createdProductIds.push(productId);
  const customerObjectId = new ObjectId(users.customerA);

  await db.collection("products").insertOne({
    _id: productId,
    name: "Unowned Product",
    storeId: "not-a-valid-store-id",
    storeName: "Broken Store",
    price: 5,
    stockQuantity: 10,
    availability: true,
  });
  const now = new Date();
  await db.collection("carts").deleteMany({ userId: customerObjectId });
  await db.collection("carts").insertOne({
    userId: customerObjectId,
    items: [{ productId, quantity: 1 }],
    createdAt: now,
    updatedAt: now,
  });
  createdCartUserIds.push(customerObjectId);

  const createResult = await createOrderViaApi(tokens.customerA, {
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
  });
  assert.equal(createResult.status, 409);
});

test("does not reuse cancelled unpaid orders when creating an order from the cart", async () => {
  const productId = new ObjectId();
  const storeId = new ObjectId();
  const otherStoreId = new ObjectId();
  createdProductIds.push(productId);
  const customerObjectId = new ObjectId(users.customerA);

  await db.collection("products").insertOne({
    _id: productId,
    name: "Organic Yogurt",
    storeId,
    storeName: "Dairy Delight",
    price: 5,
    stockQuantity: 10,
    availability: true,
  });

  const now = new Date();
  const cartItems = [{ productId, quantity: 2 }];
  await db.collection("carts").deleteMany({ userId: customerObjectId });
  await db.collection("carts").insertOne({
    userId: customerObjectId,
    items: cartItems,
    createdAt: now,
    updatedAt: now,
  });
  createdCartUserIds.push(customerObjectId);

  const orderItems = [
    {
      productId,
      name: "Organic Yogurt",
      storeId,
      storeName: "Dairy Delight",
      price: 5,
      quantity: 2,
      subtotal: 10,
    },
  ];

  const reusableCandidates = [
    {
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
      storeStatuses: {
        [String(storeId)]: "CANCELLED",
        [String(otherStoreId)]: "PENDING",
      },
    },
    {
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
      storeStatuses: { [String(storeId)]: "CANCELLED" },
    },
  ];

  const insertedOrderIds = [];

  for (const overrides of reusableCandidates) {
    const inserted = await db.collection("orders").insertOne(
      buildOrder({
        createdAt: new Date(),
        updatedAt: new Date(),
        items: orderItems,
        totalAmount: 10,
        ...overrides,
      })
    );
    insertedOrderIds.push(inserted.insertedId);
    createdOrderIds.push(inserted.insertedId);
  }

  const createResult = await createOrderViaApi(tokens.customerA, {
    deliveryInfo: {
      customerName: "Customer A",
      contactNumber: "555-0101",
      address: "123 Pine St",
    },
  });

  assert.equal(createResult.status, 201);
  const newOrderId = createResult.payload.data._id;
  createdOrderIds.push(new ObjectId(newOrderId));

  for (const insertedOrderId of insertedOrderIds) {
    assert.notEqual(newOrderId, String(insertedOrderId));
  }

  for (const overrides of reusableCandidates) {
    const saved = await db.collection("orders").findOne({
      _id: insertedOrderIds[reusableCandidates.indexOf(overrides)],
    });
    assert.equal(saved.orderStatus, overrides.orderStatus);
    assert.deepEqual(saved.storeStatuses, overrides.storeStatuses);
  }
});

test("still reuses a cancellable pending unpaid order with no cancelled store status", async () => {
  const productId = new ObjectId();
  const storeId = new ObjectId();
  createdProductIds.push(productId);
  const customerObjectId = new ObjectId(users.customerA);

  await db.collection("products").insertOne({
    _id: productId,
    name: "Fresh Spinach",
    storeId,
    storeName: "Green Valley Market",
    price: 3,
    stockQuantity: 10,
    availability: true,
  });

  const now = new Date();
  await db.collection("carts").deleteMany({ userId: customerObjectId });
  await db.collection("carts").insertOne({
    userId: customerObjectId,
    items: [{ productId, quantity: 2 }],
    createdAt: now,
    updatedAt: now,
  });
  createdCartUserIds.push(customerObjectId);

  const inserted = await db.collection("orders").insertOne(
    buildOrder({
      createdAt: new Date(),
      updatedAt: new Date(),
      items: [
        {
          productId,
          name: "Fresh Spinach",
          storeId,
          storeName: "Green Valley Market",
          price: 3,
          quantity: 2,
          subtotal: 6,
        },
      ],
      totalAmount: 6,
      orderStatus: "PENDING",
      paymentStatus: "UNPAID",
      storeStatuses: { [String(storeId)]: "PENDING" },
    })
  );
  createdOrderIds.push(inserted.insertedId);

  const createResult = await createOrderViaApi(tokens.customerA, {
    deliveryInfo: {
      customerName: "Updated Customer",
      contactNumber: "555-0199",
      address: "456 Oak St",
    },
  });

  assert.equal(createResult.status, 201);
  assert.equal(createResult.payload.data._id, String(inserted.insertedId));
  assert.deepEqual(createResult.payload.data.deliveryInfo, {
    customerName: "Updated Customer",
    contactNumber: "555-0199",
    address: "456 Oak St",
  });
});

test("exposes cancelled and unaffected per-store statuses for mixed-store orders", async () => {
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  const mixedOrderId = new ObjectId();
  const cancelledOrderId = new ObjectId();
  const now = new Date();

  await db.collection("orders").insertMany([
    {
      _id: mixedOrderId,
      ...buildOrder({
        createdAt: now,
        updatedAt: now,
        orderStatus: "PROCESSING",
        paymentStatus: "PAID",
        storeStatuses: {
          [String(storeAId)]: "CANCELLED",
          [String(storeBId)]: "PROCESSING",
        },
        items: [
          {
            productId: new ObjectId(),
            name: "Apples",
            storeId: storeAId,
            storeName: "Store A",
            price: 2,
            quantity: 1,
            subtotal: 2,
          },
          {
            productId: new ObjectId(),
            name: "Bread",
            storeId: storeBId,
            storeName: "Store B",
            price: 3,
            quantity: 1,
            subtotal: 3,
          },
        ],
        totalAmount: 5,
      }),
    },
    {
      _id: cancelledOrderId,
      ...buildOrder({
        createdAt: new Date(now.getTime() - 1000),
        updatedAt: now,
        orderStatus: "CANCELLED",
        paymentStatus: "PAID",
        storeStatuses: {
          [String(storeAId)]: "PROCESSING",
          [String(storeBId)]: "DELIVERED",
        },
        items: [
          {
            productId: new ObjectId(),
            name: "Carrots",
            storeId: storeAId,
            storeName: "Store A",
            price: 1.5,
            quantity: 1,
            subtotal: 1.5,
          },
          {
            productId: new ObjectId(),
            name: "Rolls",
            storeId: storeBId,
            storeName: "Store B",
            price: 2.5,
            quantity: 1,
            subtotal: 2.5,
          },
        ],
        totalAmount: 4,
      }),
    },
  ]);
  createdOrderIds.push(mixedOrderId, cancelledOrderId);

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);

  const mixedOrder = payload.data.find(
    (entry) => entry._id === String(mixedOrderId)
  );
  assert.ok(mixedOrder);
  assert.equal(mixedOrder.orderStatus, "PROCESSING");
  assert.deepEqual(mixedOrder.storeStatuses, [
    {
      storeId: String(storeAId),
      storeName: "Store A",
      status: "CANCELLED",
    },
    {
      storeId: String(storeBId),
      storeName: "Store B",
      status: "PROCESSING",
    },
  ]);
  assert.deepEqual(
    mixedOrder.items.map((item) => ({
      name: item.name,
      storeId: item.storeId,
      storeStatus: item.storeStatus,
    })),
    [
      { name: "Apples", storeId: String(storeAId), storeStatus: "CANCELLED" },
      {
        name: "Bread",
        storeId: String(storeBId),
        storeStatus: "PROCESSING",
      },
    ]
  );

  const fullyCancelledOrder = payload.data.find(
    (entry) => entry._id === String(cancelledOrderId)
  );
  assert.ok(fullyCancelledOrder);
  assert.deepEqual(fullyCancelledOrder.storeStatuses, [
    {
      storeId: String(storeAId),
      storeName: "Store A",
      status: "CANCELLED",
    },
    {
      storeId: String(storeBId),
      storeName: "Store B",
      status: "CANCELLED",
    },
  ]);
});

test("derives per-store statuses for legacy orders without stored storeStatuses", async () => {
  const productAId = new ObjectId();
  const productBId = new ObjectId();
  const storeAId = new ObjectId();
  const storeBId = new ObjectId();
  createdProductIds.push(productAId, productBId);

  await db.collection("products").insertMany([
    {
      _id: productAId,
      name: "Legacy Apples",
      storeId: storeAId,
      storeName: "Legacy Market",
      price: 2,
      stockQuantity: 10,
      availability: true,
    },
    {
      _id: productBId,
      name: "Legacy Bread",
      storeId: storeBId,
      storeName: "Old Bakery",
      price: 3,
      stockQuantity: 10,
      availability: true,
    },
  ]);

  const now = new Date();
  const legacyConfirmedId = new ObjectId();
  const legacyCancelledId = new ObjectId();
  const legacyUnresolvedId = new ObjectId();

  await db.collection("orders").insertMany([
    {
      _id: legacyConfirmedId,
      ...buildOrder({
        createdAt: now,
        updatedAt: now,
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        items: [
          {
            productId: productAId,
            name: "Legacy Apples",
            price: 2,
            quantity: 1,
            subtotal: 2,
          },
          {
            productId: productBId,
            name: "Legacy Bread",
            price: 3,
            quantity: 1,
            subtotal: 3,
            storeName: "Snapshot Bakery",
          },
        ],
        totalAmount: 5,
      }),
    },
    {
      _id: legacyCancelledId,
      ...buildOrder({
        createdAt: new Date(now.getTime() - 1000),
        updatedAt: now,
        orderStatus: "CANCELLED",
        paymentStatus: "PAID",
        items: [
          {
            productId: productAId,
            name: "Legacy Apples",
            price: 2,
            quantity: 1,
            subtotal: 2,
          },
        ],
        totalAmount: 2,
      }),
    },
    {
      _id: legacyUnresolvedId,
      ...buildOrder({
        createdAt: new Date(now.getTime() - 2000),
        updatedAt: now,
        orderStatus: "PENDING",
        paymentStatus: "UNPAID",
        storeStatuses: { __unresolved__: "CANCELLED" },
        items: [
          {
            productId: new ObjectId(),
            name: "Mystery Item",
            storeName: "Corner Shop",
            price: 4,
            quantity: 1,
            subtotal: 4,
          },
        ],
        totalAmount: 4,
      }),
    },
  ]);
  createdOrderIds.push(
    legacyConfirmedId,
    legacyCancelledId,
    legacyUnresolvedId
  );

  const { status, payload } = await fetchOrders(tokens.customerA);
  assert.equal(status, 200);

  const confirmedOrder = payload.data.find(
    (entry) => entry._id === String(legacyConfirmedId)
  );
  assert.ok(confirmedOrder);
  assert.deepEqual(confirmedOrder.storeStatuses, [
    {
      storeId: String(storeAId),
      storeName: "Legacy Market",
      status: "CONFIRMED",
    },
    {
      storeId: String(storeBId),
      storeName: "Snapshot Bakery",
      status: "CONFIRMED",
    },
  ]);
  assert.deepEqual(
    confirmedOrder.items.map((item) => ({
      storeId: item.storeId,
      storeName: item.storeName,
      storeStatus: item.storeStatus,
    })),
    [
      {
        storeId: String(storeAId),
        storeName: "Legacy Market",
        storeStatus: "CONFIRMED",
      },
      {
        storeId: String(storeBId),
        storeName: "Snapshot Bakery",
        storeStatus: "CONFIRMED",
      },
    ]
  );

  const cancelledOrder = payload.data.find(
    (entry) => entry._id === String(legacyCancelledId)
  );
  assert.ok(cancelledOrder);
  assert.deepEqual(cancelledOrder.storeStatuses, [
    {
      storeId: String(storeAId),
      storeName: "Legacy Market",
      status: "CANCELLED",
    },
  ]);
  assert.equal(cancelledOrder.items[0].storeStatus, "CANCELLED");

  const unresolvedOrder = payload.data.find(
    (entry) => entry._id === String(legacyUnresolvedId)
  );
  assert.ok(unresolvedOrder);
  assert.deepEqual(unresolvedOrder.storeStatuses, [
    {
      storeId: null,
      storeName: "Corner Shop",
      status: "CANCELLED",
    },
  ]);
  assert.equal(unresolvedOrder.items[0].storeStatus, "CANCELLED");
});
