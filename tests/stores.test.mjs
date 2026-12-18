import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensureStoreIndexes } from "../src/modules/stores/stores.model.js";

const ISSUER = "http://authz-test.local";
const AUDIENCE = "http://authz-test.local";
const TEST_PREFIX = "stores-test-";

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;
const users = {};
const createdStoreIds = [];

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "stores-test-key" })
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

async function adminCreateStore(body) {
  const { status, payload } = await request("/api/v1/stores", {
    method: "POST",
    token: tokens.ADMIN,
    body,
  });

  if (status === 201) createdStoreIds.push(payload.data._id);
  return { status, payload };
}

const tokens = {};

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "stores-test-key",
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
  await ensureStoreIndexes();

  const now = new Date();
  for (const [key, role] of [
    ["ADMIN", "ADMIN"],
    ["MANAGER_ONE", "STORE_MANAGER"],
    ["MANAGER_TWO", "STORE_MANAGER"],
    ["CUSTOMER", "CUSTOMER"],
  ]) {
    const doc = {
      name: `Store Test ${key}`,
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
  const ids = createdStoreIds.filter(ObjectId.isValid).map((id) => new ObjectId(id));
  if (ids.length > 0) {
    await db.collection("stores").deleteMany({ _id: { $in: ids } });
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

test("stores collection has unique partial ObjectId index on managerId", async () => {
  const indexes = await db.collection("stores").listIndexes().toArray();
  const managerIndex = indexes.find((index) => index.name === "unique_managerId");

  assert.ok(managerIndex, "unique_managerId index should exist");
  assert.equal(managerIndex.unique, true);
  assert.deepEqual(managerIndex.key, { managerId: 1 });
  assert.deepEqual(managerIndex.partialFilterExpression, {
    managerId: { $type: "objectId" },
  });
});

test("ADMIN creates a store with defaults and timestamps", async () => {
  const { status, payload } = await adminCreateStore({ name: "  Green Basket Store  " });

  assert.equal(status, 201);
  assert.equal(payload.success, true);
  assert.equal(payload.data.name, "Green Basket Store");
  assert.equal(payload.data.managerId, null);
  assert.equal(payload.data.isActive, true);
  assert.ok(payload.data.createdAt);
  assert.ok(payload.data.updatedAt);
  assert.ok(ObjectId.isValid(payload.data._id));

  const stored = await db.collection("stores").findOne({ _id: new ObjectId(payload.data._id) });
  assert.ok(stored);
  assert.equal(stored.managerId, null);
  assert.ok(stored.createdAt instanceof Date);
  assert.ok(stored.updatedAt instanceof Date);
});

test("multiple unassigned stores are allowed by partial index", async () => {
  const first = await adminCreateStore({ name: "Unassigned Store A" });
  const second = await adminCreateStore({ name: "Unassigned Store B" });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.payload.data._id, second.payload.data._id);
});

test("POST /stores validates input and rejects non-admin roles", async () => {
  const noToken = await request("/api/v1/stores", {
    method: "POST",
    body: { name: "No Auth Store" },
  });
  assert.equal(noToken.status, 401);

  for (const role of ["CUSTOMER", "MANAGER_ONE"]) {
    const res = await request("/api/v1/stores", {
      method: "POST",
      token: tokens[role],
      body: { name: "Forbidden Store" },
    });
    assert.equal(res.status, 403);
    assert.equal(res.payload.success, false);
  }

  const emptyName = await adminCreateStore({ name: "   " });
  assert.equal(emptyName.status, 400);

  const missingName = await adminCreateStore({});
  assert.equal(missingName.status, 400);

  const badManager = await adminCreateStore({ name: "Bad Manager Store", managerId: "nope" });
  assert.equal(badManager.status, 400);

  const nonBooleanActive = await adminCreateStore({ name: "Bad Active Store", isActive: "yes" });
  assert.equal(nonBooleanActive.status, 400);
});

test("ADMIN assigns a STORE_MANAGER and cannot assign them to multiple stores", async () => {
  const storeOne = await adminCreateStore({ name: "Assignable Store One" });
  const storeTwo = await adminCreateStore({ name: "Assignable Store Two" });
  const storeId = storeOne.payload.data._id;
  const managerId = String(users.MANAGER_ONE._id);

  const assigned = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId },
  });

  assert.equal(assigned.status, 200);
  assert.equal(assigned.payload.success, true);
  assert.equal(assigned.payload.data.managerId, managerId);
  assert.ok(new Date(assigned.payload.data.updatedAt) >= new Date(storeOne.payload.data.updatedAt));

  const stored = await db.collection("stores").findOne({ _id: new ObjectId(storeId) });
  assert.ok(stored.managerId instanceof ObjectId);
  assert.equal(String(stored.managerId), managerId);

  const duplicate = await request(`/api/v1/stores/${storeTwo.payload.data._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.payload.success, false);

  // Re-assigning the same manager to the same store stays allowed.
  const idempotent = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId },
  });
  assert.equal(idempotent.status, 200);
});

test("assignment verifies target user's database role and existence", async () => {
  const store = await adminCreateStore({ name: "Role Check Store" });
  const storeId = store.payload.data._id;

  const customerTarget = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: String(users.CUSTOMER._id) },
  });
  assert.equal(customerTarget.status, 400);
  assert.match(customerTarget.payload.message, /STORE_MANAGER/);

  const adminTarget = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: String(users.ADMIN._id) },
  });
  assert.equal(adminTarget.status, 400);

  const missingUser = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: new ObjectId().toHexString() },
  });
  assert.equal(missingUser.status, 404);
});

test("PATCH /stores/:id/manager validates ids and admin-only access", async () => {
  const store = await adminCreateStore({ name: "Auth Check Store" });
  const storeId = store.payload.data._id;

  const noToken = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    body: { managerId: String(users.MANAGER_TWO._id) },
  });
  assert.equal(noToken.status, 401);

  for (const role of ["CUSTOMER", "MANAGER_ONE"]) {
    const res = await request(`/api/v1/stores/${storeId}/manager`, {
      method: "PATCH",
      token: tokens[role],
      body: { managerId: String(users.MANAGER_TWO._id) },
    });
    assert.equal(res.status, 403);
  }

  const invalidStoreId = await request("/api/v1/stores/not-an-id/manager", {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: String(users.MANAGER_TWO._id) },
  });
  assert.equal(invalidStoreId.status, 400);

  const missingStore = await request(`/api/v1/stores/${new ObjectId().toHexString()}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: String(users.MANAGER_TWO._id) },
  });
  assert.equal(missingStore.status, 404);

  const invalidManagerId = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: "invalid" },
  });
  assert.equal(invalidManagerId.status, 400);

  const missingManagerId = await request(`/api/v1/stores/${storeId}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: {},
  });
  assert.equal(missingManagerId.status, 400);
});

test("unique partial index blocks duplicate ObjectId managerId at database level", async () => {
  const store = await adminCreateStore({ name: "Index Backstop Store" });
  const otherStore = await adminCreateStore({ name: "Index Backstop Store 2" });
  const managerId = users.MANAGER_TWO._id;

  await db.collection("stores").updateOne(
    { _id: new ObjectId(store.payload.data._id) },
    { $set: { managerId } }
  );

  await assert.rejects(
    db.collection("stores").updateOne(
      { _id: new ObjectId(otherStore.payload.data._id) },
      { $set: { managerId } }
    ),
    (error) => error?.code === 11000
  );
});
