import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://admin-users-test.local";
const AUDIENCE = "http://admin-users-test.local";
const TEST_PREFIX = "admin-users-test-";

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
    .setProtectedHeader({ alg: "EdDSA", kid: "admin-users-test-key" })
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

async function insertTestUser(key, role, extra = {}) {
  const id = new ObjectId();
  createdUserIds.push(id);
  users[key] = id;
  const now = new Date();

  await db.collection("user").insertOne({
    _id: id,
    name: `${TEST_PREFIX}${key}`,
    email: `${TEST_PREFIX}${key.toLowerCase()}-${Date.now()}@example.com`,
    role,
    createdAt: now,
    updatedAt: now,
    ...extra,
  });

  tokens[key] = await signToken(String(id));
  return id;
}

before(async () => {
  await connectToMongoDB();

  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  publicJwk.kid = "admin-users-test-key";
  publicJwk.alg = "EdDSA";
  publicJwk.use = "sig";

  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));

  process.env.BETTER_AUTH_JWKS_URL = `http://127.0.0.1:${jwksServer.address().port}/jwks`;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;

  await insertTestUser("ADMIN", "ADMIN", { isActive: true });
  await insertTestUser("OTHER_ADMIN", "ADMIN", { isActive: true });
  await insertTestUser("MANAGER", "STORE_MANAGER", { isActive: true });
  await insertTestUser("CUSTOMER", "CUSTOMER", { isActive: true });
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

test("rejects unauthenticated and non-admin requests to admin user endpoints", async () => {
  const listRes = await request("/api/v1/users/admin/users");
  assert.equal(listRes.status, 401);

  const statusRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/status`,
    { method: "PATCH", body: { isActive: false } }
  );
  assert.equal(statusRes.status, 401);

  for (const key of ["CUSTOMER", "MANAGER"]) {
    const forbiddenList = await request("/api/v1/users/admin/users", {
      token: tokens[key],
    });
    assert.equal(forbiddenList.status, 403);

    const forbiddenRole = await request(
      `/api/v1/users/admin/users/${users.CUSTOMER}/role`,
      { method: "PATCH", token: tokens[key], body: { role: "ADMIN" } }
    );
    assert.equal(forbiddenRole.status, 403);

    const forbiddenStatus = await request(
      `/api/v1/users/admin/users/${users.CUSTOMER}/status`,
      { method: "PATCH", token: tokens[key], body: { isActive: false } }
    );
    assert.equal(forbiddenStatus.status, 403);
  }
});

test("lists all users with pagination and validates paging input", async () => {
  const firstPage = await request("/api/v1/users/admin/users?page=1&limit=2", {
    token: tokens.ADMIN,
  });

  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.payload?.success, true);
  const data = firstPage.payload?.data;
  assert.ok(Array.isArray(data?.users));
  assert.ok(data.users.length <= 2);
  assert.equal(data.pagination.page, 1);
  assert.equal(data.pagination.limit, 2);
  assert.ok(data.pagination.total >= 4);
  assert.ok(data.pagination.totalPages >= 2);
  assert.equal(data.pagination.hasPreviousPage, false);
  assert.equal(data.pagination.hasNextPage, true);

  for (const user of data.users) {
    assert.equal(user.password, undefined);
    assert.equal(typeof user.isActive, "boolean");
  }

  const listedIds = new Set();
  for (let page = 1; page <= 5; page += 1) {
    const res = await request(
      `/api/v1/users/admin/users?page=${page}&limit=50`,
      { token: tokens.ADMIN }
    );
    assert.equal(res.status, 200);
    for (const user of res.payload.data.users) {
      listedIds.add(user.id);
    }
    if (!res.payload.data.pagination.hasNextPage) break;
  }

  for (const key of ["ADMIN", "OTHER_ADMIN", "MANAGER", "CUSTOMER"]) {
    assert.ok(listedIds.has(String(users[key])), `missing ${key} in list`);
  }

  for (const badQuery of ["page=0", "page=abc", "limit=0", "limit=abc"]) {
    const res = await request(`/api/v1/users/admin/users?${badQuery}`, {
      token: tokens.ADMIN,
    });
    assert.equal(res.status, 400);
    assert.equal(res.payload?.success, false);
  }
});

test("allows an admin to change another user's role and validates payload", async () => {
  const promoteRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/role`,
    { method: "PATCH", token: tokens.ADMIN, body: { role: "store_manager" } }
  );
  assert.equal(promoteRes.status, 200);
  assert.equal(promoteRes.payload?.data?.role, "STORE_MANAGER");
  assert.equal(
    (await db.collection("user").findOne({ _id: users.CUSTOMER }))?.role,
    "STORE_MANAGER"
  );

  const adminRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/role`,
    { method: "PATCH", token: tokens.ADMIN, body: { role: "ADMIN" } }
  );
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.payload?.data?.role, "ADMIN");

  // Role is read from the database on each request, so the new role applies.
  const elevatedList = await request("/api/v1/users/admin/users", {
    token: tokens.CUSTOMER,
  });
  assert.equal(elevatedList.status, 200);

  const demoteRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/role`,
    { method: "PATCH", token: tokens.ADMIN, body: { role: "CUSTOMER" } }
  );
  assert.equal(demoteRes.status, 200);
  assert.equal(demoteRes.payload?.data?.role, "CUSTOMER");

  for (const invalidBody of [{}, { role: "SUPERADMIN" }, { role: 5 }, []]) {
    const res = await request(
      `/api/v1/users/admin/users/${users.CUSTOMER}/role`,
      { method: "PATCH", token: tokens.ADMIN, body: invalidBody }
    );
    assert.equal(res.status, 400);
    assert.equal(res.payload?.success, false);
  }

  const invalidIdRes = await request(
    "/api/v1/users/admin/users/not-an-object-id/role",
    { method: "PATCH", token: tokens.ADMIN, body: { role: "CUSTOMER" } }
  );
  assert.equal(invalidIdRes.status, 400);

  const missingRes = await request(
    `/api/v1/users/admin/users/${new ObjectId()}/role`,
    { method: "PATCH", token: tokens.ADMIN, body: { role: "CUSTOMER" } }
  );
  assert.equal(missingRes.status, 404);
});

test("prevents an admin from changing their own role", async () => {
  const res = await request(
    `/api/v1/users/admin/users/${users.ADMIN}/role`,
    { method: "PATCH", token: tokens.ADMIN, body: { role: "CUSTOMER" } }
  );
  assert.equal(res.status, 400);
  assert.equal(res.payload?.success, false);

  const adminDoc = await db.collection("user").findOne({ _id: users.ADMIN });
  assert.equal(adminDoc?.role, "ADMIN");
});

test("blocks and unblocks any user and enforces inactive accounts of every role", async () => {
  const blockRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/status`,
    { method: "PATCH", token: tokens.ADMIN, body: { isActive: false } }
  );
  assert.equal(blockRes.status, 200);
  assert.equal(blockRes.payload?.data?.isActive, false);
  assert.equal(
    (await db.collection("user").findOne({ _id: users.CUSTOMER }))?.isActive,
    false
  );

  const blockedMe = await request("/api/v1/auth/me", {
    token: tokens.CUSTOMER,
  });
  assert.equal(blockedMe.status, 403);

  const unblockRes = await request(
    `/api/v1/users/admin/users/${users.CUSTOMER}/status`,
    { method: "PATCH", token: tokens.ADMIN, body: { isActive: true } }
  );
  assert.equal(unblockRes.status, 200);
  assert.equal(unblockRes.payload?.data?.isActive, true);
  assert.equal(
    (await request("/api/v1/auth/me", { token: tokens.CUSTOMER })).status,
    200
  );

  // Admins and managers can also be blocked by another admin.
  for (const key of ["OTHER_ADMIN", "MANAGER"]) {
    const deactivate = await request(
      `/api/v1/users/admin/users/${users[key]}/status`,
      { method: "PATCH", token: tokens.ADMIN, body: { isActive: false } }
    );
    assert.equal(deactivate.status, 200);
    assert.equal(deactivate.payload?.data?.isActive, false);

    const denied = await request("/api/v1/auth/me", { token: tokens[key] });
    assert.equal(denied.status, 403);

    const reactivate = await request(
      `/api/v1/users/admin/users/${users[key]}/status`,
      { method: "PATCH", token: tokens.ADMIN, body: { isActive: true } }
    );
    assert.equal(reactivate.status, 200);
    assert.equal(reactivate.payload?.data?.isActive, true);
  }

  for (const invalidBody of [{}, { isActive: "false" }, { isActive: 1 }, []]) {
    const res = await request(
      `/api/v1/users/admin/users/${users.CUSTOMER}/status`,
      { method: "PATCH", token: tokens.ADMIN, body: invalidBody }
    );
    assert.equal(res.status, 400);
  }

  const invalidIdRes = await request(
    "/api/v1/users/admin/users/bad-id/status",
    { method: "PATCH", token: tokens.ADMIN, body: { isActive: false } }
  );
  assert.equal(invalidIdRes.status, 400);

  const missingRes = await request(
    `/api/v1/users/admin/users/${new ObjectId()}/status`,
    { method: "PATCH", token: tokens.ADMIN, body: { isActive: false } }
  );
  assert.equal(missingRes.status, 404);
});

test("prevents an admin from deactivating themselves", async () => {
  const res = await request(
    `/api/v1/users/admin/users/${users.ADMIN}/status`,
    { method: "PATCH", token: tokens.ADMIN, body: { isActive: false } }
  );
  assert.equal(res.status, 400);
  assert.equal(res.payload?.success, false);

  const adminDoc = await db.collection("user").findOne({ _id: users.ADMIN });
  assert.notEqual(adminDoc?.isActive, false);
});
