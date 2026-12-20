import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://users-profile-test.local";
const AUDIENCE = "http://users-profile-test.local";
const TEST_PREFIX = "users-profile-test-";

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

function signToken(userId, extraClaims = {}) {
  return new SignJWT({ ...extraClaims })
    .setProtectedHeader({ alg: "EdDSA", kid: "users-profile-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function request(path, { method = "GET", token, body, rawBody } = {}) {
  const headers = {};

  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined || rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers,
    body:
      rawBody !== undefined
        ? rawBody
        : body === undefined
          ? undefined
          : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function getUserDoc(key) {
  return db.collection("user").findOne({ _id: users[key]._id });
}

before(async () => {
  const keys = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "users-profile-test-key",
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

  const now = new Date();
  const createdAt = new Date(now.getTime() - 60_000);

  const docs = {
    CUSTOMER_A: {
      name: "Customer A",
      email: `${TEST_PREFIX}a-${Date.now()}@example.test`,
      emailVerified: true,
      image: "https://example.test/avatars/a.png",
      phone: "+8801712345678",
      address: "House 1, Road 2, Dhaka",
      role: "CUSTOMER",
      createdAt,
      updatedAt: createdAt,
      customField: "keep-me",
    },
    CUSTOMER_B: {
      name: "Customer B",
      email: `${TEST_PREFIX}b-${Date.now()}@example.test`,
      emailVerified: false,
      role: "CUSTOMER",
      createdAt: now,
      updatedAt: now,
    },
    CUSTOMER_STRING_ID: {
      _id: `${TEST_PREFIX}string-user-${Date.now()}`,
      name: "String Id Customer",
      email: `${TEST_PREFIX}string-${Date.now()}@example.test`,
      emailVerified: false,
      phone: "555-0100",
      role: "CUSTOMER",
      createdAt: now,
      updatedAt: now,
    },
    MANAGER: {
      name: "Store Manager",
      email: `${TEST_PREFIX}manager-${Date.now()}@example.test`,
      emailVerified: false,
      role: "STORE_MANAGER",
      createdAt: now,
      updatedAt: now,
    },
    ADMIN: {
      name: "Admin User",
      email: `${TEST_PREFIX}admin-${Date.now()}@example.test`,
      emailVerified: false,
      role: "ADMIN",
      createdAt: now,
      updatedAt: now,
    },
  };

  for (const [key, doc] of Object.entries(docs)) {
    if (doc._id !== undefined) {
      await db.collection("user").insertOne({ ...doc });
      users[key] = { ...doc };
    } else {
      const result = await db.collection("user").insertOne({ ...doc });
      users[key] = { ...doc, _id: result.insertedId };
    }

    tokens[key] = await signToken(String(users[key]._id));
  }

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  const objectIds = Object.values(users)
    .map((u) => u._id)
    .filter((id) => id instanceof ObjectId);
  const stringIds = Object.values(users)
    .map((u) => u._id)
    .filter((id) => typeof id === "string");

  if (objectIds.length > 0 || stringIds.length > 0) {
    const allIds = [...objectIds, ...stringIds];
    const alsoStrings = [...stringIds, ...objectIds.map(String)];
    await db.collection("user").deleteMany({ _id: { $in: allIds } });
    await db.collection("session").deleteMany({ userId: { $in: alsoStrings } });
    await db.collection("account").deleteMany({ userId: { $in: alsoStrings } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  if (jwksServer) await new Promise((resolve) => jwksServer.close(resolve));
  await client.close();
});

test("GET and PATCH /users/me require a valid CUSTOMER token", async () => {
  for (const path of ["/api/v1/users/me"]) {
    const noToken = await request(path);
    assert.equal(noToken.status, 401);
    assert.equal(noToken.payload.success, false);

    const badToken = await request(path, { token: "not-a-jwt" });
    assert.equal(badToken.status, 401);

    for (const method of ["GET", "PATCH"]) {
      const body = method === "PATCH" ? { name: "Blocked" } : undefined;

      for (const role of ["MANAGER", "ADMIN"]) {
        const res = await request(path, { method, token: tokens[role], body });
        assert.equal(res.status, 403, `${role} ${method} should be forbidden`);
        assert.equal(res.payload.success, false);
        assert.match(res.payload.message, /permission/i);
      }
    }
  }
});

test("role claims in the JWT never override the database role", async () => {
  const spoofedManager = await signToken(String(users.MANAGER._id), {
    role: "CUSTOMER",
  });
  const res = await request("/api/v1/users/me", { token: spoofedManager });
  assert.equal(res.status, 403);
});

test("GET /users/me returns only the authenticated customer's profile", async () => {
  for (const [key, expected] of [
    [
      "CUSTOMER_A",
      {
        id: String(users.CUSTOMER_A._id),
        name: users.CUSTOMER_A.name,
        email: users.CUSTOMER_A.email,
        image: users.CUSTOMER_A.image,
        phone: users.CUSTOMER_A.phone,
        address: users.CUSTOMER_A.address,
      },
    ],
    [
      "CUSTOMER_B",
      {
        id: String(users.CUSTOMER_B._id),
        name: users.CUSTOMER_B.name,
        email: users.CUSTOMER_B.email,
        image: null,
        phone: null,
        address: null,
      },
    ],
    [
      "CUSTOMER_STRING_ID",
      {
        id: String(users.CUSTOMER_STRING_ID._id),
        name: users.CUSTOMER_STRING_ID.name,
        email: users.CUSTOMER_STRING_ID.email,
        image: null,
        phone: users.CUSTOMER_STRING_ID.phone,
        address: null,
      },
    ],
  ]) {
    const { status, payload } = await request("/api/v1/users/me", {
      token: tokens[key],
    });

    assert.equal(status, 200, `${key} should fetch own profile`);
    assert.equal(payload.success, true);
    assert.ok(payload.message);
    assert.deepEqual(payload.data, expected);
    assert.deepEqual(
      Object.keys(payload.data).sort(),
      ["address", "email", "id", "image", "name", "phone"]
    );
  }
});

test("PATCH /users/me updates whitelisted fields, trims values, preserves other fields and bumps updatedAt", async () => {
  const before = await getUserDoc("CUSTOMER_A");

  const { status, payload } = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.CUSTOMER_A,
    body: {
      name: "  Updated Customer A  ",
      phone: "  +880 1812-345678  ",
      address: "  New Address, Dhaka  ",
      image: "  https://example.test/avatars/a-new.png  ",
    },
  });

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.deepEqual(payload.data, {
    id: String(users.CUSTOMER_A._id),
    name: "Updated Customer A",
    email: users.CUSTOMER_A.email,
    image: "https://example.test/avatars/a-new.png",
    phone: "+880 1812-345678",
    address: "New Address, Dhaka",
  });

  const afterDoc = await getUserDoc("CUSTOMER_A");
  assert.equal(afterDoc.name, "Updated Customer A");
  assert.equal(afterDoc.phone, "+880 1812-345678");
  assert.equal(afterDoc.address, "New Address, Dhaka");
  assert.equal(afterDoc.image, "https://example.test/avatars/a-new.png");
  assert.equal(afterDoc.email, before.email);
  assert.equal(afterDoc.role, "CUSTOMER");
  assert.equal(afterDoc.emailVerified, true);
  assert.equal(afterDoc.customField, "keep-me");
  assert.equal(afterDoc.createdAt.getTime(), before.createdAt.getTime());
  assert.ok(afterDoc.updatedAt instanceof Date);
  assert.ok(afterDoc.updatedAt.getTime() > before.updatedAt.getTime());
});

test("PATCH /users/me supports partial updates and clearing optional fields", async () => {
  const beforeNameOnly = await getUserDoc("CUSTOMER_A");

  const nameOnly = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.CUSTOMER_A,
    body: { name: "Customer A Renamed" },
  });

  assert.equal(nameOnly.status, 200);
  assert.equal(nameOnly.payload.data.name, "Customer A Renamed");
  assert.equal(nameOnly.payload.data.phone, beforeNameOnly.phone);
  assert.equal(nameOnly.payload.data.address, beforeNameOnly.address);
  assert.equal(nameOnly.payload.data.image, beforeNameOnly.image);

  const beforeClear = await getUserDoc("CUSTOMER_A");
  const cleared = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.CUSTOMER_A,
    body: { phone: "   ", address: null, image: "" },
  });

  assert.equal(cleared.status, 200);
  assert.equal(cleared.payload.data.phone, "");
  assert.equal(cleared.payload.data.address, "");
  assert.equal(cleared.payload.data.image, "");
  assert.equal(cleared.payload.data.name, "Customer A Renamed");

  const afterClear = await getUserDoc("CUSTOMER_A");
  assert.ok(afterClear.updatedAt.getTime() > beforeClear.updatedAt.getTime());
});

test("PATCH /users/me rejects invalid payloads and leaves the document unchanged", async () => {
  const before = await getUserDoc("CUSTOMER_A");

  const invalidBodies = [
    {},
    { unknownField: "ignored" },
    { name: "   " },
    { name: "" },
    { name: 123 },
    { name: null },
    { name: "a".repeat(101) },
    { phone: 12345678 },
    { phone: "not-a-phone" },
    { phone: "12-34" },
    { phone: "1".repeat(31) },
    { address: 42 },
    { address: "a".repeat(301) },
    { image: 42 },
    { image: "not a url" },
    { image: "ftp://example.test/avatar.png" },
    { image: `https://example.test/${"a".repeat(2050)}` },
    { name: "Valid Name", phone: "abc" },
  ];

  for (const body of invalidBodies) {
    const res = await request("/api/v1/users/me", {
      method: "PATCH",
      token: tokens.CUSTOMER_A,
      body,
    });

    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.payload.success, false);
    assert.ok(res.payload.message);
  }

  const arrayBody = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.CUSTOMER_A,
    body: ["name"],
  });
  assert.equal(arrayBody.status, 400);

  const nullBody = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.CUSTOMER_A,
    rawBody: "null",
  });
  assert.equal(nullBody.status, 400);

  const afterDoc = await getUserDoc("CUSTOMER_A");
  assert.deepEqual(afterDoc, before);
});

test("PATCH /users/me rejects attempts to update email or role", async () => {
  const before = await getUserDoc("CUSTOMER_A");

  for (const body of [
    { email: "hacked@example.test" },
    { email: users.CUSTOMER_A.email },
    { role: "ADMIN" },
    { role: "CUSTOMER" },
    { name: "Should Not Apply", email: "hacked@example.test" },
    { name: "Should Not Apply", role: "ADMIN" },
  ]) {
    const res = await request("/api/v1/users/me", {
      method: "PATCH",
      token: tokens.CUSTOMER_A,
      body,
    });

    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.payload.success, false);
    assert.match(res.payload.message, /not allowed/i);
  }

  const afterDoc = await getUserDoc("CUSTOMER_A");
  assert.deepEqual(afterDoc, before);
});

test("PATCH /users/me only ever updates the authenticated user's own document", async () => {
  const otherBefore = await getUserDoc("CUSTOMER_B");

  const res = await request(
    `/api/v1/users/me?id=${String(users.CUSTOMER_B._id)}`,
    {
      method: "PATCH",
      token: tokens.CUSTOMER_A,
      body: {
        id: String(users.CUSTOMER_B._id),
        _id: String(users.CUSTOMER_B._id),
        email: users.CUSTOMER_B.email,
        role: "ADMIN",
        name: "Ownership Check A",
        phone: "+8801999999999",
      },
    }
  );

  // email/role are present, so the request must be rejected without side effects.
  assert.equal(res.status, 400);

  const ownAfterRejected = await getUserDoc("CUSTOMER_A");
  const otherAfterRejected = await getUserDoc("CUSTOMER_B");
  assert.deepEqual(otherAfterRejected, otherBefore);
  assert.notEqual(ownAfterRejected.name, "Ownership Check A");

  // Unknown identity fields (id/_id) are ignored; only the token owner is updated.
  const allowed = await request(
    `/api/v1/users/me?id=${String(users.CUSTOMER_B._id)}`,
    {
      method: "PATCH",
      token: tokens.CUSTOMER_A,
      body: {
        id: String(users.CUSTOMER_B._id),
        _id: String(users.CUSTOMER_B._id),
        name: "Ownership Check A",
        phone: "+8801999999999",
      },
    }
  );

  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.data.id, String(users.CUSTOMER_A._id));
  assert.equal(allowed.payload.data.name, "Ownership Check A");

  const ownAfter = await getUserDoc("CUSTOMER_A");
  const otherAfter = await getUserDoc("CUSTOMER_B");
  assert.equal(ownAfter.name, "Ownership Check A");
  assert.deepEqual(otherAfter, otherBefore);
});

test("GET /users/me returns the persisted profile after updates", async () => {
  const { status, payload } = await request("/api/v1/users/me", {
    token: tokens.CUSTOMER_A,
  });

  assert.equal(status, 200);
  assert.deepEqual(payload.data, {
    id: String(users.CUSTOMER_A._id),
    name: "Ownership Check A",
    email: users.CUSTOMER_A.email,
    image: "",
    phone: "+8801999999999",
    address: "",
  });
});
