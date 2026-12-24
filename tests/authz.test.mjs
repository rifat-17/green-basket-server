import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import express from "express";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { authorizeRoles, verifyToken } from "../src/middlewares/auth.middleware.js";
import { errorHandler } from "../src/middlewares/error.middleware.js";

const ISSUER = "http://authz-test.local";
const AUDIENCE = "http://authz-test.local";
const TEST_EMAIL_PREFIX = "authz-test-";
const ROLES = ["CUSTOMER", "STORE_MANAGER", "ADMIN"];

let jwksServer;
let apiServer;
let apiBaseUrl;
let jwksUrl;
let privateKey;
let otherPrivateKey;
let users;
const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

function signToken(userId, { key = privateKey, expiresIn = "5m", extraClaims = {} } = {}) {
  return new SignJWT({ ...extraClaims })
    .setProtectedHeader({ alg: "EdDSA", kid: "authz-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

async function request(path, { method = "GET", token, body, headers = {} } = {}) {
  const requestHeaders = { ...headers };

  if (token) {
    requestHeaders.Authorization = `Bearer ${token}`;
  }

  if (body !== undefined) {
    requestHeaders["Content-Type"] = "application/json";
  }

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

const allowAll = (req, res) => {
  res.status(200).json({ success: true, message: "ok", data: { role: req.user.role } });
};

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const otherKeys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  otherPrivateKey = otherKeys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "authz-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  jwksUrl = `http://127.0.0.1:${jwksServer.address().port}/jwks`;

  process.env.BETTER_AUTH_JWKS_URL = jwksUrl;
  process.env.BETTER_AUTH_JWT_ISSUER = ISSUER;
  process.env.BETTER_AUTH_JWT_AUDIENCE = AUDIENCE;
  process.env.BETTER_AUTH_JWT_ALGORITHMS = "EdDSA";

  await connectToMongoDB();

  const now = new Date();
  users = {};

  for (const role of ROLES) {
    const doc = {
      name: `Authz Test ${role}`,
      email: `${TEST_EMAIL_PREFIX}${role.toLowerCase()}-${Date.now()}@example.test`,
      emailVerified: false,
      role,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("user").insertOne(doc);
    users[role] = { ...doc, _id: result.insertedId };
  }

  // Temporary test-only routes using the real middleware chain.
  const app = express();
  app.use(express.json());

  app.all("/test/customer", verifyToken, authorizeRoles("CUSTOMER"), allowAll);
  app.all("/test/store-manager", verifyToken, authorizeRoles("STORE_MANAGER"), allowAll);
  app.all("/test/admin", verifyToken, authorizeRoles("ADMIN"), allowAll);
  app.all(
    "/test/admin-or-manager",
    verifyToken,
    authorizeRoles("ADMIN", "STORE_MANAGER"),
    allowAll
  );
  // Deliberately misordered: must fail closed with 401, never authorize.
  app.all("/test/misordered", authorizeRoles("ADMIN"), allowAll);

  app.use(errorHandler);

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (users) {
    const ids = Object.values(users).flatMap((user) => [user._id, String(user._id)]);
    await db.collection("user").deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
    await db.collection("session").deleteMany({ userId: { $in: ids } });
    await db.collection("account").deleteMany({ userId: { $in: ids } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

const routesByRole = {
  CUSTOMER: "/test/customer",
  STORE_MANAGER: "/test/store-manager",
  ADMIN: "/test/admin",
};

test("role matrix: each role accesses only its own protected route", async () => {
  for (const callerRole of ROLES) {
    const token = await signToken(String(users[callerRole]._id));

    for (const routeRole of ROLES) {
      const { status } = await request(routesByRole[routeRole], { token });
      const expected = callerRole === routeRole ? 200 : 403;
      assert.equal(
        status,
        expected,
        `${callerRole} on ${routesByRole[routeRole]} should be ${expected}`
      );
    }
  }
});

test("missing, malformed, expired, forged and unknown-user tokens return 401", async () => {
  assert.equal((await request("/test/admin")).status, 401);
  assert.equal((await request("/test/admin", { token: "not-a-jwt" })).status, 401);
  assert.equal(
    (await request("/test/admin", { headers: { Authorization: "Basic abc" } })).status,
    401
  );

  const expired = await signToken(String(users.ADMIN._id), { expiresIn: "-1m" });
  assert.equal((await request("/test/admin", { token: expired })).status, 401);

  const forged = await signToken(String(users.ADMIN._id), { key: otherPrivateKey });
  assert.equal((await request("/test/admin", { token: forged })).status, 401);

  const unknownUser = await signToken("64b000000000000000000000");
  assert.equal((await request("/test/admin", { token: unknownUser })).status, 401);
});

test("roles from request body, query string or JWT claims are never trusted", async () => {
  const customerToken = await signToken(String(users.CUSTOMER._id));

  const viaBody = await request("/test/admin", {
    method: "POST",
    token: customerToken,
    body: { role: "ADMIN", roles: ["ADMIN"] },
  });
  assert.equal(viaBody.status, 403);

  const viaQuery = await request("/test/admin?role=ADMIN&role=STORE_MANAGER", {
    token: customerToken,
  });
  assert.equal(viaQuery.status, 403);

  // Token claims carry ADMIN, but the database role is CUSTOMER.
  const claimSpoof = await signToken(String(users.CUSTOMER._id), {
    extraClaims: { role: "ADMIN", roles: ["ADMIN"] },
  });
  assert.equal((await request("/test/admin", { token: claimSpoof })).status, 403);
});

test("multi-role route permits listed roles and rejects others", async () => {
  const adminToken = await signToken(String(users.ADMIN._id));
  const managerToken = await signToken(String(users.STORE_MANAGER._id));
  const customerToken = await signToken(String(users.CUSTOMER._id));

  assert.equal((await request("/test/admin-or-manager", { token: adminToken })).status, 200);
  assert.equal((await request("/test/admin-or-manager", { token: managerToken })).status, 200);
  assert.equal((await request("/test/admin-or-manager", { token: customerToken })).status, 403);
});

test("authorizeRoles fails closed without req.user and rejects unknown role names", async () => {
  const adminToken = await signToken(String(users.ADMIN._id));

  // Route missing verifyToken: authorizeRoles must return 401, never allow.
  assert.equal((await request("/test/misordered", { token: adminToken })).status, 401);

  assert.throws(() => authorizeRoles(), TypeError);
  assert.throws(() => authorizeRoles("MANAGER"), TypeError);
  assert.throws(() => authorizeRoles("ADMIN", "SUPERUSER"), TypeError);
});

test("403 body follows the existing error convention", async () => {
  const customerToken = await signToken(String(users.CUSTOMER._id));
  const { status, payload } = await request("/test/admin", { token: customerToken });

  assert.equal(status, 403);
  assert.deepEqual(payload, {
    success: false,
    message: "You do not have permission to access this resource",
  });
});

test("verifyToken allows active and legacy accounts and rejects inactive accounts of every role with 403", async () => {
  const now = new Date();
  const extraUsers = [
    {
      name: "Authz Active Manager",
      email: `${TEST_EMAIL_PREFIX}active-manager-${Date.now()}@example.test`,
      emailVerified: false,
      role: "STORE_MANAGER",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Authz Inactive Manager",
      email: `${TEST_EMAIL_PREFIX}inactive-manager-${Date.now()}@example.test`,
      emailVerified: false,
      role: "STORE_MANAGER",
      isActive: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Authz Legacy Manager",
      email: `${TEST_EMAIL_PREFIX}legacy-manager-${Date.now()}@example.test`,
      emailVerified: false,
      role: "STORE_MANAGER",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Authz Inactive Customer",
      email: `${TEST_EMAIL_PREFIX}inactive-customer-${Date.now()}@example.test`,
      emailVerified: false,
      role: "CUSTOMER",
      isActive: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const inserted = await db.collection("user").insertMany(extraUsers);
  const [activeId, inactiveId, legacyId, inactiveCustomerId] = Object.values(
    inserted.insertedIds
  );

  try {
    const activeToken = await signToken(String(activeId));
    const inactiveToken = await signToken(String(inactiveId));
    const legacyToken = await signToken(String(legacyId));
    const inactiveCustomerToken = await signToken(String(inactiveCustomerId));

    const activeRes = await request("/test/store-manager", { token: activeToken });
    assert.equal(activeRes.status, 200);

    const legacyRes = await request("/test/store-manager", { token: legacyToken });
    assert.equal(legacyRes.status, 200);

    const inactiveRes = await request("/test/store-manager", { token: inactiveToken });
    assert.equal(inactiveRes.status, 403);
    assert.equal(inactiveRes.payload?.success, false);

    const inactiveCustomerRes = await request("/test/customer", {
      token: inactiveCustomerToken,
    });
    assert.equal(inactiveCustomerRes.status, 403);
    assert.equal(inactiveCustomerRes.payload?.success, false);
  } finally {
    await db.collection("user").deleteMany({
      _id: { $in: [activeId, inactiveId, legacyId, inactiveCustomerId] },
    });
  }
});
