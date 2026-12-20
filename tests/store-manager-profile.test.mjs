import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { v2 as cloudinary } from "cloudinary";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const ISSUER = "http://store-manager-profile-test.local";
const AUDIENCE = "store-manager-profile-test.local";
const TEST_PREFIX = "store-manager-profile-test-";

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

const originalEnv = {
  BETTER_AUTH_JWKS_URL: process.env.BETTER_AUTH_JWKS_URL,
  BETTER_AUTH_JWT_ISSUER: process.env.BETTER_AUTH_JWT_ISSUER,
  BETTER_AUTH_JWT_AUDIENCE: process.env.BETTER_AUTH_JWT_AUDIENCE,
  BETTER_AUTH_JWT_ALGORITHMS: process.env.BETTER_AUTH_JWT_ALGORITHMS,
};

const originalUploadStream = cloudinary.uploader.upload_stream;

let jwksServer;
let apiServer;
let apiBaseUrl;
let privateKey;

const createdUserIds = [];
const users = {};
const tokens = {};

function stubCloudinaryUpload() {
  cloudinary.uploader.upload_stream = (_options, callback) => {
    const chunks = [];

    return new Writable({
      write(chunk, _encoding, done) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        done();
      },
      final(done) {
        callback(null, {
          secure_url:
            "https://res.cloudinary.com/demo/image/upload/v1/greenbasket/profiles/manager-avatar.png",
          public_id: "greenbasket/profiles/manager-avatar",
        });
        done();
      },
    });
  };
}

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "store-manager-profile-test-key" })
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
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

async function uploadImageRequest(path, { token, buffer = TINY_PNG } = {}) {
  const form = new FormData();
  form.append("image", new Blob([buffer], { type: "image/png" }), "avatar.png");

  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: "POST",
    headers,
    body: form,
  });

  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();
  stubCloudinaryUpload();

  const keys = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  privateKey = keys.privateKey;

  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "store-manager-profile-test-key",
    alg: "EdDSA",
    use: "sig",
  };

  jwksServer = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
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

  const now = new Date();
  const insertResult = await db.collection("user").insertMany([
    {
      name: "Manager Profile User",
      email: `${TEST_PREFIX}manager@example.test`,
      emailVerified: true,
      image: "https://example.test/avatars/manager.png",
      phone: "+1-555-0201",
      address: "100 Market St",
      role: "STORE_MANAGER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: "Customer Profile User",
      email: `${TEST_PREFIX}customer@example.test`,
      emailVerified: true,
      image: "https://example.test/avatars/customer.png",
      phone: "+1-555-0202",
      address: "200 Oak Ave",
      role: "CUSTOMER",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const [managerId, customerId] = Object.values(insertResult.insertedIds);
  createdUserIds.push(managerId, customerId);
  users.manager = managerId;
  users.customer = customerId;

  tokens.manager = await signToken(String(managerId));
  tokens.customer = await signToken(String(customerId));
});

after(async () => {
  cloudinary.uploader.upload_stream = originalUploadStream;

  if (createdUserIds.length > 0) {
    await db.collection("user").deleteMany({ _id: { $in: createdUserIds } });
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  if (jwksServer) {
    await new Promise((resolve) => jwksServer.close(resolve));
  }

  await client.close();
});

test("STORE_MANAGER can fetch, update, and upload image via dedicated endpoints", async () => {
  const getRes = await request("/api/v1/users/store-manager/me", {
    token: tokens.manager,
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.payload?.success, true);
  assert.equal(getRes.payload?.data?.id, String(users.manager));
  assert.equal(getRes.payload?.data?.name, "Manager Profile User");

  const patchRes = await request("/api/v1/users/store-manager/me", {
    method: "PATCH",
    token: tokens.manager,
    body: {
      name: "Updated Manager Name",
      phone: "+1-555-0999",
      address: "300 Orchard Way",
    },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.payload?.success, true);
  assert.equal(patchRes.payload?.data?.name, "Updated Manager Name");
  assert.equal(patchRes.payload?.data?.phone, "+1-555-0999");
  assert.equal(patchRes.payload?.data?.address, "300 Orchard Way");

  const uploadRes = await uploadImageRequest(
    "/api/v1/users/store-manager/me/image",
    { token: tokens.manager }
  );
  assert.equal(uploadRes.status, 201);
  assert.equal(uploadRes.payload?.success, true);
  assert.equal(
    uploadRes.payload?.data?.url,
    "https://res.cloudinary.com/demo/image/upload/v1/greenbasket/profiles/manager-avatar.png"
  );
});

test("CUSTOMER is rejected with 403 from dedicated Store Manager profile endpoints", async () => {
  const getRes = await request("/api/v1/users/store-manager/me", {
    token: tokens.customer,
  });
  assert.equal(getRes.status, 403);

  const patchRes = await request("/api/v1/users/store-manager/me", {
    method: "PATCH",
    token: tokens.customer,
    body: { name: "Blocked" },
  });
  assert.equal(patchRes.status, 403);

  const uploadRes = await uploadImageRequest(
    "/api/v1/users/store-manager/me/image",
    { token: tokens.customer }
  );
  assert.equal(uploadRes.status, 403);
});

test("STORE_MANAGER is rejected with 403 from Customer profile endpoints", async () => {
  const getRes = await request("/api/v1/users/me", {
    token: tokens.manager,
  });
  assert.equal(getRes.status, 403);

  const patchRes = await request("/api/v1/users/me", {
    method: "PATCH",
    token: tokens.manager,
    body: { name: "Blocked" },
  });
  assert.equal(patchRes.status, 403);

  const uploadRes = await uploadImageRequest("/api/v1/users/me/image", {
    token: tokens.manager,
  });
  assert.equal(uploadRes.status, 403);
});
