import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { ensureStoreIndexes } from "../src/modules/stores/stores.model.js";

const ISSUER = "http://admin-stores-test.local";
const AUDIENCE = "http://admin-stores-test.local";
const TEST_PREFIX = "admin-stores-test-";

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;
const users = {};
const tokens = {};
const createdStoreIds = [];

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-stores-key" })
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

async function createTestStore(name) {
  const res = await request("/api/v1/stores", {
    method: "POST",
    token: tokens.ADMIN,
    body: { name },
  });
  assert.equal(res.status, 201);
  createdStoreIds.push(res.payload.data._id);
  return res.payload.data;
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "admin-stores-key",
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
  for (const [key, role, isActive] of [
    ["ADMIN", "ADMIN", true],
    ["MANAGER_ONE", "STORE_MANAGER", true],
    ["MANAGER_TWO", "STORE_MANAGER", true],
    ["INACTIVE_MANAGER", "STORE_MANAGER", false],
    ["CUSTOMER", "CUSTOMER", true],
  ]) {
    const doc = {
      name: `Admin Store Test ${key}`,
      email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.test`,
      phone: "+1 555 010 9999",
      emailVerified: false,
      role,
      isActive,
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
  const storeIds = createdStoreIds
    .filter(ObjectId.isValid)
    .map((id) => new ObjectId(id));
  if (storeIds.length > 0) {
    await db.collection("stores").deleteMany({ _id: { $in: storeIds } });
  }

  const userIds = Object.values(users).map((u) => u._id);
  if (userIds.length > 0) {
    const stringIds = userIds.map(String);
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
    await db
      .collection("session")
      .deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
    await db
      .collection("account")
      .deleteMany({ userId: { $in: [...userIds, ...stringIds] } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("GET /api/v1/stores/admin rejects unauthenticated and non-ADMIN callers", async () => {
  const noAuth = await request("/api/v1/stores/admin");
  assert.equal(noAuth.status, 401);

  for (const role of ["CUSTOMER", "MANAGER_ONE"]) {
    const res = await request("/api/v1/stores/admin", {
      token: tokens[role],
    });
    assert.equal(res.status, 403);
    assert.equal(res.payload.success, false);
  }
});

test("PATCH /api/v1/stores/:id/manager rejects inactive STORE_MANAGER accounts", async () => {
  const store = await createTestStore("Inactive Manager Guard Store");

  const res = await request(`/api/v1/stores/${store._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: String(users.INACTIVE_MANAGER._id) },
  });

  assert.equal(res.status, 400);
  assert.equal(res.payload.success, false);
  assert.match(res.payload.message, /inactive/i);
});

test("ADMIN can assign, reassign, unassign, and list stores with manager details", async () => {
  const storeA = await createTestStore("Admin Managed Store A");
  const storeB = await createTestStore("Admin Managed Store B");
  const managerOneId = String(users.MANAGER_ONE._id);
  const managerTwoId = String(users.MANAGER_TWO._id);

  // Assign manager one to store A
  const assignRes = await request(`/api/v1/stores/${storeA._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: managerOneId },
  });
  assert.equal(assignRes.status, 200);
  assert.equal(assignRes.payload.data.managerId, managerOneId);

  // Reassign store A to manager two
  const reassignRes = await request(`/api/v1/stores/${storeA._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: managerTwoId },
  });
  assert.equal(reassignRes.status, 200);
  assert.equal(reassignRes.payload.data.managerId, managerTwoId);

  // Former manager one is now free to be assigned to store B
  const assignFreedRes = await request(`/api/v1/stores/${storeB._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: managerOneId },
  });
  assert.equal(assignFreedRes.status, 200);
  assert.equal(assignFreedRes.payload.data.managerId, managerOneId);

  // List stores and verify populated manager details
  const listRes = await request("/api/v1/stores/admin", {
    token: tokens.ADMIN,
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.payload.success, true);

  const listedA = listRes.payload.data.find((s) => s.id === storeA._id);
  assert.ok(listedA);
  assert.equal(listedA.managerId, managerTwoId);
  assert.equal(listedA.manager.id, managerTwoId);
  assert.equal(listedA.manager.name, users.MANAGER_TWO.name);
  assert.equal(listedA.manager.email, users.MANAGER_TWO.email);
  assert.equal(listedA.manager.phone, users.MANAGER_TWO.phone);
  assert.equal(listedA.manager.isActive, true);

  // Unassign store A via managerId: null
  const unassignRes = await request(`/api/v1/stores/${storeA._id}/manager`, {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { managerId: null },
  });
  assert.equal(unassignRes.status, 200);
  assert.equal(unassignRes.payload.data.managerId, null);

  // Verify listed store A now has manager: null and manager two can be assigned elsewhere
  const listAfterUnassign = await request("/api/v1/stores/admin", {
    token: tokens.ADMIN,
  });
  const unlistedA = listAfterUnassign.payload.data.find(
    (s) => s.id === storeA._id
  );
  assert.ok(unlistedA);
  assert.equal(unlistedA.managerId, null);
  assert.equal(unlistedA.manager, null);
});
