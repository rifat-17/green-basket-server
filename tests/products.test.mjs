import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";

import { v2 as cloudinary } from "cloudinary";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { MAX_PRODUCTS_LIMIT } from "../src/modules/products/products.constant.js";

const ISSUER = "http://authz-test.local";
const AUDIENCE = "http://authz-test.local";
const TEST_PREFIX = "products-test-";

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

const CLOUDINARY_KEYS = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
];

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};
const originalCloudinaryEnv = Object.fromEntries(
  CLOUDINARY_KEYS.map((key) => [key, process.env[key]])
);

const originalUploadStream = cloudinary.uploader.upload_stream;
const originalDestroy = cloudinary.uploader.destroy;

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;

const users = {};
const tokens = {};
const stores = {};
const categories = {};
const createdStoreIds = [];
const createdCategoryIds = [];
const shopListing = {
  marker: "",
  tokens: {},
  stores: {},
  categoryIds: {},
  products: {},
};

let uploadBehavior = "success";
let uploadCounter = 0;
let destroyed = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "products-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

function validFields(overrides = {}) {
  return {
    name: `Test Product ${Date.now()}-${Math.random().toString(16).slice(2)}`,
    description: "A fresh test product",
    categoryId: String(categories.ACTIVE._id),
    price: "120.5",
    discountedPrice: "99.99",
    unit: "1 kg",
    stockQuantity: "5",
    ...overrides,
  };
}

async function postProduct(token, fields, { includeImage = true, file } = {}) {
  const form = new FormData();

  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) form.append(key, String(value));
  }

  if (includeImage) {
    const image = file ?? {
      buffer: TINY_PNG,
      type: "image/png",
      filename: "product.png",
    };
    form.append("image", new Blob([image.buffer], { type: image.type }), image.filename);
  }

  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/products`, {
    method: "POST",
    headers,
    body: form,
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function getPublicProducts(query = "") {
  const response = await fetch(`${apiBaseUrl}/api/v1/products${query}`);
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "products-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}/jwks`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
  process.env.CLOUDINARY_API_KEY = "test-key";
  process.env.CLOUDINARY_API_SECRET = "test-secret";

  // Stub Cloudinary uploader stream to avoid external network calls in tests.
  cloudinary.uploader.upload_stream = (options, callback) => {
    const chunks = [];
    const stream = new Writable({
      write(chunk, encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
      final(done) {
        if (uploadBehavior === "fail") {
          callback({ message: "Cloudinary upload failed", http_code: 502 });
        } else {
          uploadCounter += 1;
          callback(null, {
            secure_url: `https://res.cloudinary.com/test-cloud/image/upload/greenbasket/products/test-${uploadCounter}.png`,
            public_id: `greenbasket/products/test-${uploadCounter}`,
          });
        }
        done();
      },
    });

    return stream;
  };

  cloudinary.uploader.destroy = async (publicId, options) => {
    destroyed.push({ publicId, options });
    return { result: "ok" };
  };

  await connectToMongoDB();

  const now = new Date();
  for (const [key, role] of [
    ["MANAGER", "STORE_MANAGER"],
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `Product Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[key] = { ...doc, _id: result.insertedId };
    tokens[key] = await signToken(String(result.insertedId));
  }

  const storeDocs = [
    ["ACTIVE", "Active Test Store", users.MANAGER._id, true],
    ["INACTIVE", "Inactive Test Store", users.MANAGER_INACTIVE_STORE._id, false],
  ];

  for (const [key, name, managerId, isActive] of storeDocs) {
    const doc = { name, managerId, isActive, createdAt: now, updatedAt: now };
    const result = await db.collection("stores").insertOne(doc);
    stores[key] = { ...doc, _id: result.insertedId };
    createdStoreIds.push(result.insertedId);
  }

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  for (const [key, name, slug, isActive] of [
    ["ACTIVE", "Active Test Category", `active-test-${suffix}`, true],
    ["INACTIVE", "Inactive Test Category", `inactive-test-${suffix}`, false],
  ]) {
    const doc = {
      name: `${name} ${suffix}`,
      slug,
      image: null,
      isActive,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("categories").insertOne(doc);
    categories[key] = { ...doc, _id: result.insertedId };
    createdCategoryIds.push(result.insertedId);
  }

  const shopSuffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  shopListing.marker = `shop-list-${shopSuffix}`;
  shopListing.tokens = {
    name: `${shopListing.marker} [name]+ (a.b)?`,
    description: `${shopListing.marker} [description]+ (c.d)?`,
    category: `${shopListing.marker} [category]+ (e.f)?`,
    store: `${shopListing.marker} [store]+ (g.h)?`,
  };

  for (const [key, name] of [
    ["A", `${shopListing.marker} Alpha Store`],
    ["B", `${shopListing.marker} Beta Store`],
    ["C", shopListing.tokens.store],
  ]) {
    const doc = {
      name,
      managerId: new ObjectId(),
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("stores").insertOne(doc);
    shopListing.stores[key] = { ...doc, _id: result.insertedId };
    createdStoreIds.push(result.insertedId);
  }

  shopListing.categoryIds = {
    vegetables: new ObjectId(),
    fruits: new ObjectId(),
    dairy: new ObjectId(),
    bakery: new ObjectId(),
    eggs: new ObjectId(),
  };

  const shopBaseTime = Date.UTC(2099, 0, 1, 0, 0, 0);
  const shopProductDocs = [
    [
      "P1",
      {
        name: `Carrots ${shopListing.tokens.name}`,
        description: "Crunchy root vegetable",
        categoryId: shopListing.categoryIds.vegetables,
        categoryName: "Vegetables",
        storeId: shopListing.stores.A._id,
        storeName: shopListing.stores.A.name,
        price: 100,
        discountedPrice: null,
        stockQuantity: 10,
        availability: true,
        createdAt: new Date(shopBaseTime + 1000),
      },
    ],
    [
      "P2",
      {
        name: `${shopListing.marker} Apples`,
        description: `Sweet orchard fruit ${shopListing.tokens.description}`,
        categoryId: shopListing.categoryIds.fruits,
        categoryName: "Fruits",
        storeId: shopListing.stores.A._id,
        storeName: shopListing.stores.A.name,
        price: 100,
        discountedPrice: 50,
        stockQuantity: 4,
        availability: true,
        createdAt: new Date(shopBaseTime + 2000),
      },
    ],
    [
      "P3",
      {
        name: `${shopListing.marker} Milk`,
        description: "Fresh dairy",
        categoryId: shopListing.categoryIds.dairy,
        categoryName: shopListing.tokens.category,
        storeId: shopListing.stores.B._id,
        storeName: shopListing.stores.B.name,
        price: 200,
        discountedPrice: 150,
        stockQuantity: 0,
        availability: false,
        createdAt: new Date(shopBaseTime + 3000),
      },
    ],
    [
      "P4",
      {
        name: `${shopListing.marker} Bread`,
        description: "Baked loaf",
        categoryId: shopListing.categoryIds.bakery,
        categoryName: "Bakery",
        storeId: shopListing.stores.C._id,
        storeName: shopListing.stores.C.name,
        price: 80,
        discountedPrice: null,
        stockQuantity: 7,
        availability: true,
        createdAt: new Date(shopBaseTime + 4000),
      },
    ],
    [
      "P5",
      {
        name: `${shopListing.marker} Eggs`,
        description: "Free range eggs",
        categoryId: shopListing.categoryIds.eggs,
        categoryName: "Eggs",
        storeId: shopListing.stores.B._id,
        storeName: shopListing.stores.B.name,
        price: 120,
        discountedPrice: null,
        stockQuantity: 0,
        availability: false,
        createdAt: new Date(shopBaseTime + 5000),
      },
    ],
    [
      "P6",
      {
        name: `${shopListing.marker} Spinach`,
        description: "Leafy greens",
        categoryId: shopListing.categoryIds.vegetables,
        categoryName: "Vegetables",
        storeId: shopListing.stores.A._id,
        storeName: shopListing.stores.A.name,
        price: 140,
        discountedPrice: 90,
        stockQuantity: 12,
        availability: true,
        createdAt: new Date(shopBaseTime + 6000),
      },
    ],
  ];

  for (const [key, overrides] of shopProductDocs) {
    const doc = {
      categoryId: categories.ACTIVE._id,
      imageUrl: "https://placehold.co/600x400?text=shop-listing-test",
      imagePublicId: `test-placeholder/${shopListing.marker}-${key}`,
      unit: "1 kg",
      updatedAt: overrides.createdAt,
      ...overrides,
    };
    const result = await db.collection("products").insertOne(doc);
    shopListing.products[key] = { ...doc, _id: result.insertedId };
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdStoreIds.length > 0) {
    await db.collection("products").deleteMany({
      storeId: { $in: createdStoreIds },
    });
    await db.collection("stores").deleteMany({
      _id: { $in: createdStoreIds },
    });
  }

  if (createdCategoryIds.length > 0) {
    await db.collection("categories").deleteMany({
      _id: { $in: createdCategoryIds },
    });
  }

  const userIds = Object.values(users).map((u) => u._id);
  if (userIds.length > 0) {
    const stringIds = userIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
    await db.collection("session").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
    await db.collection("account").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
  }

  cloudinary.uploader.upload_stream = originalUploadStream;
  cloudinary.uploader.destroy = originalDestroy;

  for (const key of CLOUDINARY_KEYS) {
    if (originalCloudinaryEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalCloudinaryEnv[key];
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("STORE_MANAGER creates a product with image and server-resolved store/category", async () => {
  uploadBehavior = "success";
  const fields = validFields({
    name: "  Organic Carrots  ",
    description: "  Fresh carrots from the farm  ",
    // Client-supplied values must be ignored.
    storeId: new ObjectId().toHexString(),
    storeName: "Fake Client Store",
    categoryName: "Fake Client Category",
  });

  const { status, payload } = await postProduct(tokens.MANAGER, fields);

  assert.equal(status, 201);
  assert.equal(payload.success, true);
  assert.equal(payload.data.name, "Organic Carrots");
  assert.equal(payload.data.description, "Fresh carrots from the farm");
  assert.equal(payload.data.categoryId, String(categories.ACTIVE._id));
  assert.equal(payload.data.categoryName, categories.ACTIVE.name);
  assert.equal(payload.data.storeId, String(stores.ACTIVE._id));
  assert.equal(payload.data.storeName, stores.ACTIVE.name);
  assert.match(payload.data.imageUrl, /^https:\/\/res\.cloudinary\.com\//);
  assert.match(payload.data.imagePublicId, /^greenbasket\/products\//);
  assert.equal(payload.data.price, 120.5);
  assert.equal(payload.data.discountedPrice, 99.99);
  assert.equal(payload.data.unit, "1 kg");
  assert.equal(payload.data.stockQuantity, 5);
  assert.equal(payload.data.availability, true);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);
  assert.ok(ObjectId.isValid(payload.data._id));

  const stored = await db.collection("products").findOne({
    _id: new ObjectId(payload.data._id),
  });
  assert.ok(stored);
  assert.ok(stored.storeId instanceof ObjectId);
  assert.equal(String(stored.storeId), String(stores.ACTIVE._id));
  assert.ok(stored.categoryId instanceof ObjectId);
  assert.equal(stored.imageUrl, payload.data.imageUrl);
  assert.equal(stored.imagePublicId, payload.data.imagePublicId);
  assert.ok(stored.createdAt instanceof Date);
  assert.ok(stored.updatedAt instanceof Date);
});

test("product availability is derived from stockQuantity and optional discount defaults to null", async () => {
  uploadBehavior = "success";
  const fields = validFields({
    name: `Out Of Stock ${Date.now()}`,
    stockQuantity: "0",
    discountedPrice: "",
  });

  const { status, payload } = await postProduct(tokens.MANAGER, fields);

  assert.equal(status, 201);
  assert.equal(payload.data.stockQuantity, 0);
  assert.equal(payload.data.availability, false);
  assert.equal(payload.data.discountedPrice, null);
});

test("POST /api/v1/products rejects missing/invalid fields with 400", async () => {
  uploadBehavior = "success";
  const invalidCases = [
    { name: undefined },
    { name: "   " },
    { description: undefined },
    { description: "   " },
    { categoryId: "not-an-id" },
    { price: undefined },
    { price: "0" },
    { price: "-10" },
    { price: "abc" },
    { discountedPrice: "0" },
    { discountedPrice: "120.5" },
    { discountedPrice: "150" },
    { discountedPrice: "abc" },
    { unit: undefined },
    { unit: "   " },
    { stockQuantity: undefined },
    { stockQuantity: "-1" },
    { stockQuantity: "1.5" },
    { stockQuantity: "abc" },
  ];

  for (const overrides of invalidCases) {
    const { status, payload } = await postProduct(
      tokens.MANAGER,
      validFields(overrides)
    );
    assert.equal(
      status,
      400,
      `Expected 400 for ${JSON.stringify(overrides)}`
    );
    assert.equal(payload.success, false);
  }

  const beforeCount = uploadCounter;
  const missingImage = await postProduct(
    tokens.MANAGER,
    validFields(),
    { includeImage: false }
  );
  assert.equal(missingImage.status, 400);
  assert.match(missingImage.payload.message, /Image file is required/i);
  assert.equal(uploadCounter, beforeCount);

  const badType = await postProduct(tokens.MANAGER, validFields(), {
    file: {
      buffer: Buffer.from("not an image"),
      type: "text/plain",
      filename: "notes.txt",
    },
  });
  assert.equal(badType.status, 400);
  assert.equal(badType.payload.success, false);
});

test("returns 400 for inactive or nonexistent category", async () => {
  uploadBehavior = "success";

  const inactive = await postProduct(
    tokens.MANAGER,
    validFields({ categoryId: String(categories.INACTIVE._id) })
  );
  assert.equal(inactive.status, 400);
  assert.match(inactive.payload.message, /category/i);

  const missing = await postProduct(
    tokens.MANAGER,
    validFields({ categoryId: new ObjectId().toHexString() })
  );
  assert.equal(missing.status, 400);
});

test("returns 409 when manager has no assigned active store", async () => {
  uploadBehavior = "success";

  const noStore = await postProduct(tokens.MANAGER_NO_STORE, validFields());
  assert.equal(noStore.status, 409);
  assert.equal(noStore.payload.success, false);
  assert.match(noStore.payload.message, /active store/i);

  const inactiveStore = await postProduct(
    tokens.MANAGER_INACTIVE_STORE,
    validFields()
  );
  assert.equal(inactiveStore.status, 409);
});

test("enforces authentication and STORE_MANAGER role", async () => {
  uploadBehavior = "success";

  const noToken = await postProduct(null, validFields());
  assert.equal(noToken.status, 401);

  for (const role of ["ADMIN", "CUSTOMER"]) {
    const res = await postProduct(tokens[role], validFields());
    assert.equal(res.status, 403, `Expected 403 for ${role}`);
    assert.equal(res.payload.success, false);
  }
});

test("image upload failure returns 502 and does not create product", async () => {
  const name = `Upload Failure Product ${Date.now()}`;

  try {
    uploadBehavior = "fail";
    const { status, payload } = await postProduct(
      tokens.MANAGER,
      validFields({ name })
    );

    assert.equal(status, 502);
    assert.equal(payload.success, false);
    assert.match(payload.message, /Cloudinary upload failed/i);

    const stored = await db.collection("products").findOne({ name });
    assert.equal(stored, null);
  } finally {
    uploadBehavior = "success";
  }
});

test("database failure after upload cleans up uploaded image and returns 500", async () => {
  const name = `Cleanup Failure Product ${Date.now()}`;
  destroyed = [];
  uploadBehavior = "success";

  const originalCollection = db.collection.bind(db);
  let expectedPublicId;

  db.collection = (collectionName, options) => {
    if (collectionName === "products") {
      return {
        insertOne: async () => {
          throw new Error("Simulated database failure");
        },
      };
    }
    return originalCollection(collectionName, options);
  };

  try {
    const beforeUploads = uploadCounter;
    const { status, payload } = await postProduct(
      tokens.MANAGER,
      validFields({ name })
    );

    assert.equal(status, 500);
    assert.equal(payload.success, false);
    assert.equal(uploadCounter, beforeUploads + 1);
    expectedPublicId = `greenbasket/products/test-${uploadCounter}`;

    assert.ok(
      destroyed.some((entry) => entry.publicId === expectedPublicId),
      "uploaded image should be deleted after DB failure"
    );

    const stored = await originalCollection("products").findOne({ name });
    assert.equal(stored, null);
  } finally {
    db.collection = originalCollection;
  }
});

test("GET /api/v1/products preserves legacy array response and newest-first ordering", async () => {
  const { status, payload } = await getPublicProducts();

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(payload.message, "Products fetched successfully");
  assert.ok(Array.isArray(payload.data));
  assert.equal("pagination" in payload, false);

  const expectedOrder = ["P6", "P5", "P4", "P3", "P2", "P1"].map((key) =>
    String(shopListing.products[key]._id)
  );

  assert.deepEqual(
    payload.data.slice(0, expectedOrder.length).map((product) => String(product._id)),
    expectedOrder
  );

  for (let index = 1; index < payload.data.length; index += 1) {
    assert.ok(
      new Date(payload.data[index - 1].createdAt) >=
        new Date(payload.data[index].createdAt),
      "products should be sorted by createdAt descending"
    );
  }
});

test("GET /api/v1/products searches case-insensitively with escaped regex across supported fields", async () => {
  const cases = [
    { field: "name", token: shopListing.tokens.name, key: "P1" },
    { field: "description", token: shopListing.tokens.description, key: "P2" },
    { field: "categoryName", token: shopListing.tokens.category, key: "P3" },
    { field: "storeName", token: shopListing.tokens.store, key: "P4" },
  ];

  for (const { field, token, key } of cases) {
    const { status, payload } = await getPublicProducts(
      `?search=${encodeURIComponent(token.toUpperCase())}`
    );

    assert.equal(status, 200, `Expected 200 for ${field} search`);
    assert.ok(Array.isArray(payload.data));
    assert.equal("pagination" in payload, false);
    assert.deepEqual(
      payload.data.map((product) => String(product._id)),
      [String(shopListing.products[key]._id)],
      `Expected search to match ${field}`
    );
  }
});

test("GET /api/v1/products filters by effective price using discount when present", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);

  const midRange = await getPublicProducts(
    `?search=${markerQuery}&minPrice=60&maxPrice=90`
  );
  assert.equal(midRange.status, 200);
  assert.deepEqual(
    midRange.payload.data.map((product) => String(product._id)),
    ["P6", "P4"].map((key) => String(shopListing.products[key]._id))
  );

  const upperRange = await getPublicProducts(
    `?search=${markerQuery}&minPrice=100&maxPrice=120`
  );
  assert.equal(upperRange.status, 200);
  assert.deepEqual(
    upperRange.payload.data.map((product) => String(product._id)),
    ["P5", "P1"].map((key) => String(shopListing.products[key]._id))
  );

  const maxOnly = await getPublicProducts(
    `?search=${markerQuery}&maxPrice=50`
  );
  assert.equal(maxOnly.status, 200);
  assert.deepEqual(
    maxOnly.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P2._id)]
  );

  const minOnly = await getPublicProducts(
    `?search=${markerQuery}&minPrice=150`
  );
  assert.equal(minOnly.status, 200);
  assert.deepEqual(
    minOnly.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P3._id)]
  );
});

test("GET /api/v1/products filters by exact storeId", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);

  const storeA = await getPublicProducts(
    `?search=${markerQuery}&storeId=${shopListing.stores.A._id.toHexString()}`
  );
  assert.equal(storeA.status, 200);
  assert.deepEqual(
    storeA.payload.data.map((product) => String(product._id)),
    ["P6", "P2", "P1"].map((key) => String(shopListing.products[key]._id))
  );

  const storeB = await getPublicProducts(
    `?search=${markerQuery}&storeId=${shopListing.stores.B._id.toHexString()}`
  );
  assert.equal(storeB.status, 200);
  assert.deepEqual(
    storeB.payload.data.map((product) => String(product._id)),
    ["P5", "P3"].map((key) => String(shopListing.products[key]._id))
  );

  const missingStore = await getPublicProducts(
    `?search=${markerQuery}&storeId=${new ObjectId().toHexString()}`
  );
  assert.equal(missingStore.status, 200);
  assert.deepEqual(missingStore.payload.data, []);
});

test("GET /api/v1/products filters by exact categoryId", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);

  const vegetables = await getPublicProducts(
    `?search=${markerQuery}&categoryId=${shopListing.categoryIds.vegetables.toHexString()}`
  );
  assert.equal(vegetables.status, 200);
  assert.equal(vegetables.payload.success, true);
  assert.equal(vegetables.payload.message, "Products fetched successfully");
  assert.ok(Array.isArray(vegetables.payload.data));
  assert.equal("pagination" in vegetables.payload, false);
  assert.deepEqual(
    vegetables.payload.data.map((product) => String(product._id)),
    ["P6", "P1"].map((key) => String(shopListing.products[key]._id))
  );

  const eggs = await getPublicProducts(
    `?search=${markerQuery}&categoryId=${shopListing.categoryIds.eggs.toHexString()}`
  );
  assert.equal(eggs.status, 200);
  assert.deepEqual(
    eggs.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P5._id)]
  );

  const unusedCategory = await getPublicProducts(
    `?search=${markerQuery}&categoryId=${new ObjectId().toHexString()}`
  );
  assert.equal(unusedCategory.status, 200);
  assert.deepEqual(unusedCategory.payload.data, []);
  assert.equal("pagination" in unusedCategory.payload, false);
});

test("GET /api/v1/products combines categoryId with search, filters, and pagination", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const categoryId = shopListing.categoryIds.vegetables.toHexString();
  const baseQuery = `?search=${markerQuery}&categoryId=${categoryId}`;

  const searchOnly = await getPublicProducts(
    `?search=${encodeURIComponent("spinach")}&categoryId=${categoryId}`
  );
  assert.equal(searchOnly.status, 200);
  assert.ok(Array.isArray(searchOnly.payload.data));
  assert.equal("pagination" in searchOnly.payload, false);
  assert.deepEqual(
    searchOnly.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P6._id)]
  );

  const combinedFilters = await getPublicProducts(
    `${baseQuery}&storeId=${shopListing.stores.A._id.toHexString()}` +
      "&availability=true&minPrice=60&maxPrice=95"
  );
  assert.equal(combinedFilters.status, 200);
  assert.ok(Array.isArray(combinedFilters.payload.data));
  assert.equal("pagination" in combinedFilters.payload, false);
  assert.deepEqual(
    combinedFilters.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P6._id)]
  );

  const pageOne = await getPublicProducts(`${baseQuery}&page=1&limit=1`);
  assert.equal(pageOne.status, 200);
  assert.ok(Array.isArray(pageOne.payload.data));
  assert.deepEqual(
    pageOne.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P6._id)]
  );
  assert.deepEqual(pageOne.payload.pagination, {
    page: 1,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const pageTwo = await getPublicProducts(`${baseQuery}&page=2&limit=1`);
  assert.equal(pageTwo.status, 200);
  assert.ok(Array.isArray(pageTwo.payload.data));
  assert.deepEqual(
    pageTwo.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P1._id)]
  );
  assert.deepEqual(pageTwo.payload.pagination, {
    page: 2,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
});

test("GET /api/v1/products filters by availability true and false", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);

  const available = await getPublicProducts(
    `?search=${markerQuery}&availability=true`
  );
  assert.equal(available.status, 200);
  assert.deepEqual(
    available.payload.data.map((product) => String(product._id)),
    ["P6", "P4", "P2", "P1"].map((key) => String(shopListing.products[key]._id))
  );

  const unavailable = await getPublicProducts(
    `?search=${markerQuery}&availability=false`
  );
  assert.equal(unavailable.status, 200);
  assert.deepEqual(
    unavailable.payload.data.map((product) => String(product._id)),
    ["P5", "P3"].map((key) => String(shopListing.products[key]._id))
  );
});

test("GET /api/v1/products combines search, store, availability, and price filters", async () => {
  const { status, payload } = await getPublicProducts(
    `?search=${encodeURIComponent(shopListing.marker)}` +
      `&storeId=${shopListing.stores.A._id.toHexString()}` +
      "&availability=true&minPrice=85&maxPrice=100"
  );

  assert.equal(status, 200);
  assert.ok(Array.isArray(payload.data));
  assert.equal("pagination" in payload, false);
  assert.deepEqual(
    payload.data.map((product) => String(product._id)),
    ["P6", "P1"].map((key) => String(shopListing.products[key]._id))
  );
});

test("GET /api/v1/products paginates with defaults, custom limits, maximum limit, and metadata", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const newestFirst = ["P6", "P5", "P4", "P3", "P2", "P1"].map((key) =>
    String(shopListing.products[key]._id)
  );

  const pageDefault = await getPublicProducts(
    `?search=${markerQuery}&page=1`
  );
  assert.equal(pageDefault.status, 200);
  assert.ok(Array.isArray(pageDefault.payload.data));
  assert.deepEqual(
    pageDefault.payload.data.map((product) => String(product._id)),
    newestFirst
  );
  assert.deepEqual(pageDefault.payload.pagination, {
    page: 1,
    limit: 12,
    total: 6,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  const limitDefault = await getPublicProducts(
    `?search=${markerQuery}&limit=2`
  );
  assert.equal(limitDefault.status, 200);
  assert.deepEqual(
    limitDefault.payload.data.map((product) => String(product._id)),
    newestFirst.slice(0, 2)
  );
  assert.deepEqual(limitDefault.payload.pagination, {
    page: 1,
    limit: 2,
    total: 6,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const secondPage = await getPublicProducts(
    `?search=${markerQuery}&page=2&limit=2`
  );
  assert.equal(secondPage.status, 200);
  assert.deepEqual(
    secondPage.payload.data.map((product) => String(product._id)),
    newestFirst.slice(2, 4)
  );
  assert.deepEqual(secondPage.payload.pagination, {
    page: 2,
    limit: 2,
    total: 6,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: true,
  });

  const maxLimit = await getPublicProducts(
    `?search=${markerQuery}&limit=500`
  );
  assert.equal(maxLimit.status, 200);
  assert.equal(maxLimit.payload.data.length, 6);
  assert.deepEqual(maxLimit.payload.pagination, {
    page: 1,
    limit: MAX_PRODUCTS_LIMIT,
    total: 6,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
});

test("GET /api/v1/products returns empty data and pagination metadata for out-of-range pages", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const { status, payload } = await getPublicProducts(
    `?search=${markerQuery}&page=4&limit=2`
  );

  assert.equal(status, 200);
  assert.deepEqual(payload.data, []);
  assert.deepEqual(payload.pagination, {
    page: 4,
    limit: 2,
    total: 6,
    totalPages: 3,
    hasNextPage: false,
    hasPreviousPage: true,
  });
});

test("GET /api/v1/products sorts by newest and oldest createdAt", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const ids = (keys) => keys.map((key) => String(shopListing.products[key]._id));
  const newest = ids(["P6", "P5", "P4", "P3", "P2", "P1"]);
  const oldest = ids(["P1", "P2", "P3", "P4", "P5", "P6"]);

  for (const [query, expected] of [
    [`?search=${markerQuery}`, newest],
    [`?search=${markerQuery}&sort=`, newest],
    [`?search=${markerQuery}&sort=newest`, newest],
    [`?search=${markerQuery}&sort=oldest`, oldest],
  ]) {
    const { status, payload } = await getPublicProducts(query);
    assert.equal(status, 200, `Expected 200 for ${query}`);
    assert.equal("pagination" in payload, false);
    assert.deepEqual(
      payload.data.map((product) => String(product._id)),
      expected,
      `Unexpected order for ${query}`
    );
  }
});

test("GET /api/v1/products sorts by effective price including discounts", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const ids = (keys) => keys.map((key) => String(shopListing.products[key]._id));

  const lowToHigh = await getPublicProducts(
    `?search=${markerQuery}&sort=price-low-to-high`
  );
  assert.equal(lowToHigh.status, 200);
  assert.equal("pagination" in lowToHigh.payload, false);
  assert.deepEqual(
    lowToHigh.payload.data.map((product) => String(product._id)),
    ids(["P2", "P4", "P6", "P1", "P5", "P3"])
  );
  for (const product of lowToHigh.payload.data) {
    assert.equal("_effectivePrice" in product, false);
  }

  const highToLow = await getPublicProducts(
    `?search=${markerQuery}&sort=price-high-to-low`
  );
  assert.equal(highToLow.status, 200);
  assert.equal("pagination" in highToLow.payload, false);
  assert.deepEqual(
    highToLow.payload.data.map((product) => String(product._id)),
    ids(["P3", "P5", "P1", "P6", "P4", "P2"])
  );
});

test("GET /api/v1/products combines sorting with search, filters, and pagination", async () => {
  const markerQuery = encodeURIComponent(shopListing.marker);
  const categoryId = shopListing.categoryIds.vegetables.toHexString();
  const baseQuery =
    `?search=${markerQuery}&categoryId=${categoryId}` +
    "&sort=price-low-to-high";

  const filtered = await getPublicProducts(
    `?search=${markerQuery}&availability=true&sort=price-high-to-low`
  );
  assert.equal(filtered.status, 200);
  assert.equal("pagination" in filtered.payload, false);
  assert.deepEqual(
    filtered.payload.data.map((product) => String(product._id)),
    ["P1", "P6", "P4", "P2"].map((key) =>
      String(shopListing.products[key]._id)
    )
  );

  const pageOne = await getPublicProducts(`${baseQuery}&page=1&limit=1`);
  assert.equal(pageOne.status, 200);
  assert.deepEqual(
    pageOne.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P6._id)]
  );
  assert.deepEqual(pageOne.payload.pagination, {
    page: 1,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const pageTwo = await getPublicProducts(`${baseQuery}&page=2&limit=1`);
  assert.equal(pageTwo.status, 200);
  assert.deepEqual(
    pageTwo.payload.data.map((product) => String(product._id)),
    [String(shopListing.products.P1._id)]
  );
  assert.deepEqual(pageTwo.payload.pagination, {
    page: 2,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
});

test("GET /api/v1/products rejects invalid query parameters with 400", async () => {
  const invalidQueries = [
    "?page=0",
    "?page=-1",
    "?page=abc",
    "?limit=0",
    "?limit=-5",
    "?limit=abc",
    "?minPrice=-1",
    "?minPrice=abc",
    "?minPrice=Infinity",
    "?maxPrice=NaN",
    "?minPrice=20&maxPrice=10",
    "?storeId=not-an-object-id",
    "?categoryId=not-an-object-id",
    "?categoryId=123",
    "?categoryId=123456789012",
    "?availability=yes",
    "?availability=1",
    "?availability=TRUE",
    "?sort=popular",
    "?sort=price",
    "?sort=price-asc",
    "?sort=NEWEST",
    "?sort=oldest&sort=newest",
  ];

  for (const query of invalidQueries) {
    const { status, payload } = await getPublicProducts(query);

    assert.equal(status, 400, `Expected 400 for ${query}`);
    assert.equal(payload.success, false);
    assert.ok(payload.message);
  }
});
