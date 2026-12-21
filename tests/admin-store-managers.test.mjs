import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://admin-store-managers-test.local";
const AUDIENCE = "admin-store-managers-test.local";
const TEST_PREFIX = "admin-store-managers-test-";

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

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-store-managers-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function request(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();

  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  publicJwk.kid = "admin-store-managers-test-key";
  publicJwk.alg = "EdDSA";
  publicJwk.use = "sig";

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });

  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksAddress = jwksServer.address();

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksAddress.port}/jwks`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiAddress = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${apiAddress.port}`;

  const now = new Date();
  for (const role of ["ADMIN", "STORE_MANAGER", "CUSTOMER"]) {
    const id = new ObjectId();
    createdUserIds.push(id);
    users[role] = id;

    await db.collection("user").insertOne({
      _id: id,
      name: `${TEST_PREFIX}${role}`,
      email: `${TEST_PREFIX}${role.toLowerCase()}@example.com`,
      role,
      createdAt: now,
      updatedAt: now,
    });

    tokens[role] = await signToken(String(id));
  }

  const inactiveManagerId = new ObjectId();
  createdUserIds.push(inactiveManagerId);
  users.INACTIVE_MANAGER = inactiveManagerId;
  await db.collection("user").insertOne({
    _id: inactiveManagerId,
    name: `${TEST_PREFIX}INACTIVE_MANAGER`,
    email: `${TEST_PREFIX}inactive-manager@example.com`,
    role: "STORE_MANAGER",
    isActive: false,
    createdAt: now,
    updatedAt: now,
  });
});

after(async () => {
  if (createdUserIds.length > 0) {
    await db.collection("user").deleteMany({ _id: { $in: createdUserIds } });
  }

  await new Promise((resolve) => apiServer.close(resolve));
  await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

test("rejects unauthenticated requests to admin store-manager endpoints", async () => {
  const listRes = await request("/api/v1/users/admin/store-managers");
  assert.equal(listRes.status, 401);
  assert.equal(listRes.payload?.success, false);

  const patchRes = await request(
    `/api/v1/users/admin/store-managers/${users.STORE_MANAGER}/status`,
    { method: "PATCH", body: { isActive: false } }
  );
  assert.equal(patchRes.status, 401);
  assert.equal(patchRes.payload?.success, false);
});

test("rejects CUSTOMER and STORE_MANAGER from admin store-manager endpoints", async () => {
  for (const role of ["CUSTOMER", "STORE_MANAGER"]) {
    const listRes = await request("/api/v1/users/admin/store-managers", {
      token: tokens[role],
    });
    assert.equal(listRes.status, 403);
    assert.equal(listRes.payload?.success, false);

    const patchRes = await request(
      `/api/v1/users/admin/store-managers/${users.STORE_MANAGER}/status`,
      { method: "PATCH", token: tokens[role], body: { isActive: false } }
    );
    assert.equal(patchRes.status, 403);
    assert.equal(patchRes.payload?.success, false);
  }
});

test("lists STORE_MANAGER accounts with isActive defaulting to true for legacy records", async () => {
  const { status, payload } = await request("/api/v1/users/admin/store-managers", {
    token: tokens.ADMIN,
  });

  assert.equal(status, 200);
  assert.equal(payload?.success, true);
  assert.ok(Array.isArray(payload.data));

  const legacyManager = payload.data.find(
    (manager) => manager.id === String(users.STORE_MANAGER)
  );
  const inactiveManager = payload.data.find(
    (manager) => manager.id === String(users.INACTIVE_MANAGER)
  );
  const customerEntry = payload.data.find(
    (manager) => manager.id === String(users.CUSTOMER)
  );
  const adminEntry = payload.data.find(
    (manager) => manager.id === String(users.ADMIN)
  );

  assert.ok(legacyManager);
  assert.equal(legacyManager.isActive, true);
  assert.equal(legacyManager.role, "STORE_MANAGER");

  assert.ok(inactiveManager);
  assert.equal(inactiveManager.isActive, false);

  assert.equal(customerEntry, undefined);
  assert.equal(adminEntry, undefined);
});

test("validates store manager ID and status payload", async () => {
  const invalidIdRes = await request(
    "/api/v1/users/admin/store-managers/not-an-object-id/status",
    {
      method: "PATCH",
      token: tokens.ADMIN,
      body: { isActive: false },
    }
  );
  assert.equal(invalidIdRes.status, 400);
  assert.equal(invalidIdRes.payload?.success, false);

  for (const invalidBody of [{}, { isActive: "false" }, { isActive: 1 }, []]) {
    const res = await request(
      `/api/v1/users/admin/store-managers/${users.STORE_MANAGER}/status`,
      {
        method: "PATCH",
        token: tokens.ADMIN,
        body: invalidBody,
      }
    );
    assert.equal(res.status, 400);
    assert.equal(res.payload?.success, false);
  }

  const missingManagerRes = await request(
    `/api/v1/users/admin/store-managers/${new ObjectId()}/status`,
    {
      method: "PATCH",
      token: tokens.ADMIN,
      body: { isActive: false },
    }
  );
  assert.equal(missingManagerRes.status, 404);

  const nonManagerRes = await request(
    `/api/v1/users/admin/store-managers/${users.CUSTOMER}/status`,
    {
      method: "PATCH",
      token: tokens.ADMIN,
      body: { isActive: false },
    }
  );
  assert.equal(nonManagerRes.status, 404);
});

test("activates and deactivates a STORE_MANAGER account", async () => {
  const deactivateRes = await request(
    `/api/v1/users/admin/store-managers/${users.STORE_MANAGER}/status`,
    {
      method: "PATCH",
      token: tokens.ADMIN,
      body: { isActive: false },
    }
  );

  assert.equal(deactivateRes.status, 200);
  assert.equal(deactivateRes.payload?.success, true);
  assert.equal(deactivateRes.payload?.data?.id, String(users.STORE_MANAGER));
  assert.equal(deactivateRes.payload?.data?.isActive, false);

  const deactivatedDoc = await db
    .collection("user")
    .findOne({ _id: users.STORE_MANAGER });
  assert.equal(deactivatedDoc?.isActive, false);

  const activateRes = await request(
    `/api/v1/users/admin/store-managers/${users.STORE_MANAGER}/status`,
    {
      method: "PATCH",
      token: tokens.ADMIN,
      body: { isActive: true },
    }
  );

  assert.equal(activateRes.status, 200);
  assert.equal(activateRes.payload?.success, true);
  assert.equal(activateRes.payload?.data?.isActive, true);

  const activatedDoc = await db
    .collection("user")
    .findOne({ _id: users.STORE_MANAGER });
  assert.equal(activatedDoc?.isActive, true);
});
