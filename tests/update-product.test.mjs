import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";

import { v2 as cloudinary } from "cloudinary";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://update-product-test.local";
const AUDIENCE = "http://update-product-test.local";
const TEST_PREFIX = "update-product-test-";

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
const seededProductIds = [];

let uploadBehavior = "success";
let uploadCounter = 0;
let destroyed = [];

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "update-product-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function patchProduct(
  token,
  productId,
  fields = {},
  { includeImage = false, file, json = false } = {}
) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  let body;

  if (json && !includeImage) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(fields);
  } else {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) body.append(key, String(value));
    }
    if (includeImage) {
      const image = file ?? {
        buffer: TINY_PNG,
        type: "image/png",
        filename: "replacement.png",
      };
      body.append(
        "image",
        new Blob([image.buffer], { type: image.type }),
        image.filename
      );
    }
  }

  const response = await fetch(
    `${apiBaseUrl}/api/v1/products/${productId}`,
    { method: "PATCH", headers, body }
  );
  const payload = await response.json().catch(() => null);

  return { status: response.status, payload };
}

async function insertProduct(overrides = {}) {
  const now = new Date();
  const doc = {
    name: `Update Product ${Date.now()}-${Math.random().toString(16).slice(2)}`,
    description: "Original description",
    categoryId: categories.ACTIVE_1._id,
    categoryName: categories.ACTIVE_1.name,
    storeId: stores.ACTIVE._id,
    storeName: stores.ACTIVE.name,
    imageUrl:
      "https://res.cloudinary.com/test-cloud/image/upload/greenbasket/products/original.png",
    imagePublicId: "greenbasket/products/original",
    price: 120,
    discountedPrice: 90,
    unit: "1 kg",
    stockQuantity: 5,
    availability: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  const result = await db.collection("products").insertOne(doc);
  seededProductIds.push(result.insertedId);
  return { ...doc, _id: result.insertedId };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "update-product-test-key",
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
            secure_url: `https://res.cloudinary.com/test-cloud/image/upload/greenbasket/products/update-test-${uploadCounter}.png`,
            public_id: `greenbasket/products/update-test-${uploadCounter}`,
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
    ["MANAGER_A", "STORE_MANAGER"],
    ["MANAGER_B", "STORE_MANAGER"],
    ["MANAGER_NO_STORE", "STORE_MANAGER"],
    ["MANAGER_INACTIVE_STORE", "STORE_MANAGER"],
    ["ADMIN", "ADMIN"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `Update Product Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}-${Math.random()
        .toString(16)
        .slice(2)}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[key] = { ...doc, _id: result.insertedId };
    tokens[key] = await signToken(String(result.insertedId));
  }

  for (const [key, name, managerId, isActive] of [
    ["ACTIVE", "Update Test Active Store", users.MANAGER_A._id, true],
    ["OTHER", "Update Test Other Store", users.MANAGER_B._id, true],
    ["INACTIVE", "Update Test Inactive Store", users.MANAGER_INACTIVE_STORE._id, false],
  ]) {
    const doc = { name, managerId, isActive, createdAt: now, updatedAt: now };
    const result = await db.collection("stores").insertOne(doc);
    stores[key] = { ...doc, _id: result.insertedId };
    createdStoreIds.push(result.insertedId);
  }

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  for (const [key, name, isActive] of [
    ["ACTIVE_1", "Update Test Category One", true],
    ["ACTIVE_2", "Update Test Category Two", true],
    ["INACTIVE", "Update Test Category Inactive", false],
  ]) {
    const doc = {
      name: `${name} ${suffix}`,
      slug: `${key.toLowerCase()}-${suffix}`,
      image: null,
      isActive,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("categories").insertOne(doc);
    categories[key] = { ...doc, _id: result.insertedId };
    createdCategoryIds.push(result.insertedId);
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (seededProductIds.length > 0) {
    await db.collection("products").deleteMany({
      _id: { $in: seededProductIds },
    });
  }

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

test("STORE_MANAGER updates own product fields, recalculates availability and ignores store spoofing", async () => {
  uploadBehavior = "success";
  const product = await insertProduct();
  const beforeUploads = uploadCounter;
  destroyed = [];

  const { status, payload } = await patchProduct(
    tokens.MANAGER_A,
    String(product._id),
    {
      name: "  Updated Mango  ",
      description: "  Updated description  ",
      categoryId: String(categories.ACTIVE_2._id),
      price: "200",
      discountedPrice: "150",
      unit: "2 kg",
      stockQuantity: "0",
      // Client-supplied ownership/name fields must be ignored.
      storeId: new ObjectId().toHexString(),
      storeName: "Spoofed Store",
      categoryName: "Spoofed Category",
    }
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(payload.data.name, "Updated Mango");
  assert.equal(payload.data.description, "Updated description");
  assert.equal(payload.data.categoryId, String(categories.ACTIVE_2._id));
  assert.equal(payload.data.categoryName, categories.ACTIVE_2.name);
  assert.equal(payload.data.price, 200);
  assert.equal(payload.data.discountedPrice, 150);
  assert.equal(payload.data.unit, "2 kg");
  assert.equal(payload.data.stockQuantity, 0);
  assert.equal(payload.data.availability, false);
  assert.equal(String(payload.data.storeId), String(stores.ACTIVE._id));
  assert.equal(payload.data.storeName, stores.ACTIVE.name);
  assert.equal(payload.data.imageUrl, product.imageUrl);
  assert.equal(payload.data.imagePublicId, product.imagePublicId);
  assert.equal(uploadCounter, beforeUploads);
  assert.equal(destroyed.length, 0);

  const stored = await db.collection("products").findOne({ _id: product._id });
  assert.equal(stored.name, "Updated Mango");
  assert.equal(stored.availability, false);
  assert.equal(stored.stockQuantity, 0);
  assert.equal(String(stored.storeId), String(stores.ACTIVE._id));

  // Restock and clear the discount (blank discountedPrice -> null).
  const restocked = await patchProduct(
    tokens.MANAGER_A,
    String(product._id),
    { stockQuantity: 8, discountedPrice: "" },
    { json: true }
  );

  assert.equal(restocked.status, 200);
  assert.equal(restocked.payload.data.stockQuantity, 8);
  assert.equal(restocked.payload.data.availability, true);
  assert.equal(restocked.payload.data.discountedPrice, null);
  assert.equal(restocked.payload.data.price, 200);
  assert.equal(restocked.payload.data.name, "Updated Mango");
});

test("replacement image is uploaded before update and old image is deleted after success", async () => {
  uploadBehavior = "success";
  const product = await insertProduct();
  const beforeUploads = uploadCounter;
  destroyed = [];

  const { status, payload } = await patchProduct(
    tokens.MANAGER_A,
    String(product._id),
    { price: "130" },
    { includeImage: true }
  );

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.equal(uploadCounter, beforeUploads + 1);
  const newPublicId = `greenbasket/products/update-test-${uploadCounter}`;
  assert.equal(payload.data.imagePublicId, newPublicId);
  assert.match(payload.data.imageUrl, /update-test-\d+\.png$/);
  assert.notEqual(payload.data.imagePublicId, product.imagePublicId);
  assert.equal(payload.data.price, 130);

  assert.deepEqual(
    destroyed.map((entry) => entry.publicId),
    [product.imagePublicId]
  );

  const stored = await db.collection("products").findOne({ _id: product._id });
  assert.equal(stored.imagePublicId, newPublicId);
  assert.equal(stored.imageUrl, payload.data.imageUrl);
});

test("enforces store ownership and requires an active store", async () => {
  uploadBehavior = "success";
  const ownProduct = await insertProduct();
  const otherProduct = await insertProduct({
    storeId: stores.OTHER._id,
    storeName: stores.OTHER.name,
    name: "Other Store Product",
  });

  destroyed = [];
  const beforeUploads = uploadCounter;

  // Other manager cannot touch this product, even with a replacement image.
  const otherAttempt = await patchProduct(
    tokens.MANAGER_B,
    String(ownProduct._id),
    { name: "Hijacked" },
    { includeImage: true }
  );
  assert.equal(otherAttempt.status, 403);
  assert.equal(otherAttempt.payload.success, false);
  assert.match(otherAttempt.payload.message, /belong/i);
  assert.equal(uploadCounter, beforeUploads);
  assert.equal(destroyed.length, 0);

  const storedOwn = await db.collection("products").findOne({ _id: ownProduct._id });
  assert.equal(storedOwn.name, ownProduct.name);
  assert.equal(storedOwn.imagePublicId, ownProduct.imagePublicId);

  // Manager A cannot update another store's product by ID or spoofed storeId.
  const crossAttempt = await patchProduct(
    tokens.MANAGER_A,
    String(otherProduct._id),
    { name: "Hijacked", storeId: String(stores.OTHER._id) }
  );
  assert.equal(crossAttempt.status, 403);
  assert.equal(crossAttempt.payload.success, false);

  const storedOther = await db.collection("products").findOne({ _id: otherProduct._id });
  assert.equal(storedOther.name, "Other Store Product");

  for (const token of [tokens.MANAGER_NO_STORE, tokens.MANAGER_INACTIVE_STORE]) {
    const res = await patchProduct(token, String(ownProduct._id), { name: "Nope" });
    assert.equal(res.status, 409);
    assert.equal(res.payload.success, false);
    assert.match(res.payload.message, /active store/i);
  }
});

test("validates product id, fields, active category and missing products", async () => {
  uploadBehavior = "success";
  const product = await insertProduct({
    name: "Validation Product",
    price: 120,
    discountedPrice: 90,
  });

  const invalidId = await patchProduct(tokens.MANAGER_A, "not-an-id", {
    name: "X",
  });
  assert.equal(invalidId.status, 400);
  assert.equal(invalidId.payload.success, false);

  const missing = await patchProduct(
    tokens.MANAGER_A,
    new ObjectId().toHexString(),
    { name: "X" }
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.payload.success, false);

  const empty = await patchProduct(tokens.MANAGER_A, String(product._id), {});
  assert.equal(empty.status, 400);
  assert.equal(empty.payload.success, false);

  const invalidCases = [
    { name: "   " },
    { description: "   " },
    { categoryId: "not-an-id" },
    { categoryId: String(categories.INACTIVE._id) },
    { categoryId: new ObjectId().toHexString() },
    { price: "0" },
    { price: "-10" },
    { price: "abc" },
    { discountedPrice: "0" },
    { discountedPrice: "abc" },
    { discountedPrice: "120" },
    { price: "100", discountedPrice: "150" },
    // Existing discount (90) would no longer be less than the new price.
    { price: "80" },
    { unit: "   " },
    { stockQuantity: "-1" },
    { stockQuantity: "1.5" },
    { stockQuantity: "abc" },
  ];

  for (const fields of invalidCases) {
    const res = await patchProduct(
      tokens.MANAGER_A,
      String(product._id),
      fields
    );
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(fields)}`);
    assert.equal(res.payload.success, false);
  }

  const inactiveImage = await patchProduct(
    tokens.MANAGER_A,
    String(product._id),
    { categoryId: String(categories.INACTIVE._id) },
    { includeImage: true }
  );
  assert.equal(inactiveImage.status, 400);

  const stillOriginal = await db.collection("products").findOne({ _id: product._id });
  assert.equal(stillOriginal.name, "Validation Product");
  assert.equal(stillOriginal.price, 120);
  assert.equal(stillOriginal.discountedPrice, 90);
});

test("requires authentication and STORE_MANAGER role", async () => {
  uploadBehavior = "success";
  const product = await insertProduct();

  const noToken = await patchProduct(null, String(product._id), { name: "Nope" });
  assert.equal(noToken.status, 401);

  for (const role of ["ADMIN", "CUSTOMER"]) {
    const res = await patchProduct(tokens[role], String(product._id), {
      name: "Nope",
    });
    assert.equal(res.status, 403, `Expected 403 for ${role}`);
    assert.equal(res.payload.success, false);
  }

  const stored = await db.collection("products").findOne({ _id: product._id });
  assert.equal(stored.name, product.name);
});

test("failed replacement upload returns 502 and leaves product untouched", async () => {
  const product = await insertProduct();
  const beforeUploads = uploadCounter;
  destroyed = [];

  try {
    uploadBehavior = "fail";
    const res = await patchProduct(
      tokens.MANAGER_A,
      String(product._id),
      { name: "Should Not Persist" },
      { includeImage: true }
    );

    assert.equal(res.status, 502);
    assert.equal(res.payload.success, false);
    assert.match(res.payload.message, /Cloudinary upload failed/i);
    assert.equal(uploadCounter, beforeUploads);
    assert.equal(destroyed.length, 0);

    const stored = await db.collection("products").findOne({ _id: product._id });
    assert.equal(stored.name, product.name);
    assert.equal(stored.imagePublicId, product.imagePublicId);
  } finally {
    uploadBehavior = "success";
  }
});

test("database update failure cleans up new image and keeps old image", async () => {
  uploadBehavior = "success";
  const product = await insertProduct({
    imagePublicId: "greenbasket/products/old-keep-me",
    imageUrl:
      "https://res.cloudinary.com/test-cloud/image/upload/greenbasket/products/old-keep-me.png",
  });
  const beforeUploads = uploadCounter;
  destroyed = [];

  const originalCollection = db.collection.bind(db);
  let newPublicId;

  db.collection = (collectionName, options) => {
    if (collectionName === "products") {
      const realCollection = originalCollection(collectionName, options);
      return new Proxy(realCollection, {
        get(target, prop) {
          if (prop === "findOneAndUpdate") {
            return async () => {
              throw new Error("Simulated database failure");
            };
          }
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return originalCollection(collectionName, options);
  };

  try {
    const res = await patchProduct(
      tokens.MANAGER_A,
      String(product._id),
      { name: "Should Roll Back" },
      { includeImage: true }
    );

    assert.equal(res.status, 500);
    assert.equal(res.payload.success, false);
    assert.equal(uploadCounter, beforeUploads + 1);
    newPublicId = `greenbasket/products/update-test-${uploadCounter}`;

    const destroyedIds = destroyed.map((entry) => entry.publicId);
    assert.ok(
      destroyedIds.includes(newPublicId),
      "newly uploaded image should be cleaned up after DB failure"
    );
    assert.ok(
      !destroyedIds.includes(product.imagePublicId),
      "old image must not be deleted when DB update fails"
    );

    const stored = await originalCollection("products").findOne({
      _id: product._id,
    });
    assert.equal(stored.name, product.name);
    assert.equal(stored.imagePublicId, product.imagePublicId);
  } finally {
    db.collection = originalCollection;
  }
});
