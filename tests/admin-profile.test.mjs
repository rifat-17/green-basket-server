import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://admin-profile-test.local";
const AUDIENCE = "admin-profile-test.local";
const TEST_PREFIX = "admin-profile-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-profile-test-key" })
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
  publicJwk.kid = "admin-profile-test-key";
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
      phone: "555-0100",
      address: "100 Admin Way",
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    tokens[role] = await signToken(String(id));
  }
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

test("rejects unauthenticated and non-ADMIN requests to admin profile endpoints", async () => {
  const unauthGet = await request("/api/v1/users/admin/me");
  assert.equal(unauthGet.status, 401);

  const unauthPatch = await request("/api/v1/users/admin/me", {
    method: "PATCH",
    body: { name: "Updated" },
  });
  assert.equal(unauthPatch.status, 401);

  for (const role of ["CUSTOMER", "STORE_MANAGER"]) {
    const getRes = await request("/api/v1/users/admin/me", {
      token: tokens[role],
    });
    assert.equal(getRes.status, 403);

    const patchRes = await request("/api/v1/users/admin/me", {
      method: "PATCH",
      token: tokens[role],
      body: { name: "Updated" },
    });
    assert.equal(patchRes.status, 403);
  }
});

test("returns current admin profile from GET /api/v1/users/admin/me", async () => {
  const { status, payload } = await request("/api/v1/users/admin/me", {
    token: tokens.ADMIN,
  });

  assert.equal(status, 200);
  assert.equal(payload?.success, true);
  assert.equal(payload?.data?.id, String(users.ADMIN));
  assert.equal(payload?.data?.name, `${TEST_PREFIX}ADMIN`);
  assert.equal(payload?.data?.email, `${TEST_PREFIX}admin@example.com`);
  assert.equal(payload?.data?.phone, "555-0100");
  assert.equal(payload?.data?.address, "100 Admin Way");
});

test("validates admin profile updates and blocks role, email, and isActive changes", async () => {
  for (const protectedPayload of [
    { email: "new@example.com" },
    { role: "CUSTOMER" },
    { isActive: false },
  ]) {
    const res = await request("/api/v1/users/admin/me", {
      method: "PATCH",
      token: tokens.ADMIN,
      body: protectedPayload,
    });
    assert.equal(res.status, 400);
    assert.equal(res.payload?.success, false);
  }

  const invalidPhone = await request("/api/v1/users/admin/me", {
    method: "PATCH",
    token: tokens.ADMIN,
    body: { phone: "123" },
  });
  assert.equal(invalidPhone.status, 400);

  const emptyPayload = await request("/api/v1/users/admin/me", {
    method: "PATCH",
    token: tokens.ADMIN,
    body: {},
  });
  assert.equal(emptyPayload.status, 400);
});

test("updates admin name, phone, and address via PATCH /api/v1/users/admin/me", async () => {
  const { status, payload } = await request("/api/v1/users/admin/me", {
    method: "PATCH",
    token: tokens.ADMIN,
    body: {
      name: "Updated Admin",
      phone: "+1 555 234 5678",
      address: "200 Market Square",
    },
  });

  assert.equal(status, 200);
  assert.equal(payload?.success, true);
  assert.equal(payload?.data?.name, "Updated Admin");
  assert.equal(payload?.data?.phone, "+1 555 234 5678");
  assert.equal(payload?.data?.address, "200 Market Square");
  assert.equal(payload?.data?.email, `${TEST_PREFIX}admin@example.com`);
});
