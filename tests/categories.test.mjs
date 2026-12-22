import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensureCategoryIndexes } from "../src/modules/categories/categories.model.js";

const ISSUER = "http://authz-test.local";
const AUDIENCE = "http://authz-test.local";
const TEST_PREFIX = "categories-test-";

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;
const users = {};
const tokens = {};
const createdCategoryIds = [];

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "categories-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function request(path, { method = "GET", token, body } = {}) {
  const headers = {};

  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

let uniqueCounter = 0;

async function adminCreateCategory(overrides = {}) {
  uniqueCounter += 1;
  const suffix = `${Date.now()}-${uniqueCounter}`;
  const body = {
    name: `Category ${suffix}`,
    slug: `category-${suffix}`,
    ...overrides,
  };

  const { status, payload } = await request("/api/v1/categories", {
    method: "POST",
    token: tokens.ADMIN,
    body,
  });

  if (status === 201) createdCategoryIds.push(payload.data._id);
  return { status, payload, body };
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "categories-test-key",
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

  await connectToMongoDB();
  await ensureCategoryIndexes();

  const now = new Date();
  for (const [key, role] of [
    ["ADMIN", "ADMIN"],
    ["MANAGER", "STORE_MANAGER"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `Category Test ${key}`,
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

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  const ids = createdCategoryIds.filter(ObjectId.isValid).map((id) => new ObjectId(id));
  if (ids.length > 0) {
    await db.collection("categories").deleteMany({ _id: { $in: ids } });
  }

  const userIds = Object.values(users).map((u) => u._id);
  if (userIds.length > 0) {
    const stringIds = userIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
    await db.collection("session").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
    await db.collection("account").deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("categories collection has unique indexes on name and slug", async () => {
  const indexes = await db.collection("categories").listIndexes().toArray();
  const nameIndex = indexes.find((index) => index.name === "unique_category_name");
  const slugIndex = indexes.find((index) => index.name === "unique_category_slug");

  assert.ok(nameIndex);
  assert.equal(nameIndex.unique, true);
  assert.deepEqual(nameIndex.key, { name: 1 });

  assert.ok(slugIndex);
  assert.equal(slugIndex.unique, true);
  assert.deepEqual(slugIndex.key, { slug: 1 });
});

test("GET /api/v1/categories returns only active categories", async () => {
  const active = await adminCreateCategory({
    image: "https://example.com/category.jpg",
  });
  assert.equal(active.status, 201);

  const inactive = await adminCreateCategory({ isActive: false });
  assert.equal(inactive.status, 201);

  const response = await request("/api/v1/categories");
  assert.equal(response.status, 200);
  assert.equal(response.payload.success, true);
  assert.ok(Array.isArray(response.payload.data));

  const ids = response.payload.data.map((category) => category._id);
  assert.ok(ids.includes(active.payload.data._id));
  assert.ok(!ids.includes(inactive.payload.data._id));
  assert.ok(response.payload.data.every((category) => category.isActive === true));
});

test("ADMIN creates a category with defaults and timestamps", async () => {
  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const expectedSlug = `fresh-produce-${uniqueSuffix}`;
  const { status, payload, body } = await adminCreateCategory({
    name: "  Fresh Produce  ",
    slug: `  Fresh-Produce-${uniqueSuffix}  `,
  });

  assert.equal(status, 201);
  assert.equal(payload.success, true);
  assert.equal(payload.data.name, "Fresh Produce");
  assert.equal(payload.data.slug, expectedSlug);
  assert.equal(payload.data.image, null);
  assert.equal(payload.data.isActive, true);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);
  assert.ok(ObjectId.isValid(payload.data._id));

  const stored = await db.collection("categories").findOne({ _id: new ObjectId(payload.data._id) });
  assert.ok(stored);
  assert.equal(stored.slug, expectedSlug);
  assert.ok(stored.createdAt instanceof Date);
  assert.ok(stored.updatedAt instanceof Date);
  assert.ok(body);
});

test("POST /api/v1/categories is admin-only", async () => {
  const noToken = await request("/api/v1/categories", {
    method: "POST",
    body: { name: "No Auth", slug: "no-auth" },
  });
  assert.equal(noToken.status, 401);

  for (const role of ["CUSTOMER", "MANAGER"]) {
    const res = await request("/api/v1/categories", {
      method: "POST",
      token: tokens[role],
      body: { name: `Forbidden ${role}`, slug: `forbidden-${role.toLowerCase()}` },
    });
    assert.equal(res.status, 403);
    assert.equal(res.payload.success, false);
  }
});

test("POST /api/v1/categories validates required fields", async () => {
  const cases = [
    {},
    { name: "Only Name" },
    { slug: "only-slug" },
    { name: "   ", slug: "blank-name" },
    { name: "Blank Slug", slug: "   " },
    { name: "Bad Slug", slug: "bad slug!" },
    { name: "Bad Active", slug: "bad-active", isActive: "yes" },
    { name: "Bad Image", slug: "bad-image", image: 123 },
  ];

  for (const body of cases) {
    const { status, payload } = await request("/api/v1/categories", {
      method: "POST",
      token: tokens.ADMIN,
      body,
    });
    assert.equal(status, 400, `Expected 400 for ${JSON.stringify(body)}`);
    assert.equal(payload.success, false);
  }
});

test("POST /api/v1/categories rejects duplicate names and slugs with 409", async () => {
  const first = await adminCreateCategory();
  assert.equal(first.status, 201);

  const duplicateName = await request("/api/v1/categories", {
    method: "POST",
    token: tokens.ADMIN,
    body: {
      name: first.body.name,
      slug: `${first.body.slug}-different`,
    },
  });
  assert.equal(duplicateName.status, 409);
  assert.match(duplicateName.payload.message, /name/i);

  const duplicateSlug = await request("/api/v1/categories", {
    method: "POST",
    token: tokens.ADMIN,
    body: {
      name: `${first.body.name} Different`,
      slug: first.body.slug.toUpperCase(),
    },
  });
  assert.equal(duplicateSlug.status, 409);
  assert.match(duplicateSlug.payload.message, /slug/i);
});

test("unique indexes block duplicate name and slug at database level", async () => {
  const first = await adminCreateCategory();
  assert.equal(first.status, 201);

  await assert.rejects(
    db.collection("categories").insertOne({
      name: first.body.name,
      slug: `direct-${Date.now()}`,
      image: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    (error) => error?.code === 11000
  );

  await assert.rejects(
    db.collection("categories").insertOne({
      name: `Direct ${Date.now()}`,
      slug: first.body.slug,
      image: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    (error) => error?.code === 11000
  );
});
