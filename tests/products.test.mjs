import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";

import { v2 as cloudinary } from "cloudinary";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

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
