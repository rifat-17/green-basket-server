import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";

import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ObjectId } from "mongodb";
import { v2 as cloudinary } from "cloudinary";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";
import { PROFILE_IMAGE_FOLDER } from "../src/config/cloudinary.config.js";

const ISSUER = "http://users-profile-image-test.local";
const AUDIENCE = "http://users-profile-image-test.local";
const TEST_PREFIX = "users-profile-image-test-";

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

const users = {};
const tokens = {};

let uploadCalls = 0;
let lastUploadOptions = null;
let lastUploadBuffer = null;
let nextUploadResult = {
  secure_url: "https://res.cloudinary.com/demo/image/upload/v1/greenbasket/profiles/avatar-1.png",
  public_id: "greenbasket/profiles/avatar-1",
};

function stubCloudinaryUpload() {
  cloudinary.uploader.upload_stream = (options, callback) => {
    uploadCalls += 1;
    lastUploadOptions = options;
    const chunks = [];

    return new Writable({
      write(chunk, _encoding, done) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        done();
      },
      final(done) {
        lastUploadBuffer = Buffer.concat(chunks);
        callback(null, nextUploadResult);
        done();
      },
    });
  };
}

function signToken(userId) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "users-profile-image-test-key" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function postImage({ token, buffer = TINY_PNG, type = "image/png", filename = "avatar.png", includeFile = true } = {}) {
  const form = new FormData();

  if (includeFile) {
    form.append("image", new Blob([buffer], { type }), filename);
  }

  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${apiBaseUrl}/api/v1/users/me/image`, {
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
    kid: "users-profile-image-test-key",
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
  const docs = {
    CUSTOMER: {
      name: "Profile Image Customer",
      email: `${TEST_PREFIX}customer-${Date.now()}@example.test`,
      emailVerified: false,
      image: "https://example.test/old-avatar.png",
      role: "CUSTOMER",
      createdAt: now,
      updatedAt: now,
    },
    MANAGER: {
      name: "Profile Image Manager",
      email: `${TEST_PREFIX}manager-${Date.now()}@example.test`,
      emailVerified: false,
      role: "STORE_MANAGER",
      createdAt: now,
      updatedAt: now,
    },
    ADMIN: {
      name: "Profile Image Admin",
      email: `${TEST_PREFIX}admin-${Date.now()}@example.test`,
      emailVerified: false,
      role: "ADMIN",
      createdAt: now,
      updatedAt: now,
    },
  };

  for (const [key, doc] of Object.entries(docs)) {
    const result = await db.collection("user").insertOne({ ...doc });
    users[key] = { ...doc, _id: result.insertedId };
    tokens[key] = await signToken(String(result.insertedId));
  }

  stubCloudinaryUpload();

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  cloudinary.uploader.upload_stream = originalUploadStream;

  const objectIds = Object.values(users).map((u) => u._id);
  const ids = [...objectIds, ...objectIds.map(String)];
  if (objectIds.length > 0) {
    await db.collection("user").deleteMany({ _id: { $in: objectIds } });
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

test("CUSTOMER uploads a profile image and receives the hosted URL without modifying the user document", async () => {
  cloudinary.uploader.upload_stream = originalUploadStream;
  stubCloudinaryUpload();

  uploadCalls = 0;
  lastUploadOptions = null;
  lastUploadBuffer = null;

  const beforeDoc = await db.collection("user").findOne({ _id: users.CUSTOMER._id });

  const { status, payload } = await postImage({ token: tokens.CUSTOMER });

  assert.equal(status, 201);
  assert.deepEqual(payload, {
    success: true,
    message: "Profile image uploaded successfully",
    data: {
      url: nextUploadResult.secure_url,
      publicId: nextUploadResult.public_id,
    },
  });

  assert.equal(uploadCalls, 1);
  assert.equal(lastUploadOptions.folder, PROFILE_IMAGE_FOLDER);
  assert.equal(lastUploadOptions.folder, "greenbasket/profiles");
  assert.equal(lastUploadOptions.resource_type, "image");
  assert.deepEqual(lastUploadBuffer, TINY_PNG);

  const afterDoc = await db.collection("user").findOne({ _id: users.CUSTOMER._id });
  assert.deepEqual(afterDoc, beforeDoc);
  assert.equal(afterDoc.image, "https://example.test/old-avatar.png");
});

test("missing file returns 400 without calling Cloudinary", async () => {
  uploadCalls = 0;

  const { status, payload } = await postImage({
    token: tokens.CUSTOMER,
    includeFile: false,
  });

  assert.equal(status, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /Image file is required/i);
  assert.equal(uploadCalls, 0);
});

test("invalid file type returns 400 without calling Cloudinary", async () => {
  uploadCalls = 0;

  const { status, payload } = await postImage({
    token: tokens.CUSTOMER,
    buffer: Buffer.from("not an image"),
    type: "text/plain",
    filename: "notes.txt",
  });

  assert.equal(status, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /Only JPEG, PNG and WebP images are allowed/i);
  assert.equal(uploadCalls, 0);
});

test("files larger than 5 MB return 400 without calling Cloudinary", async () => {
  uploadCalls = 0;

  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 1);

  const { status, payload } = await postImage({
    token: tokens.CUSTOMER,
    buffer: oversized,
    type: "image/png",
    filename: "large.png",
  });

  assert.equal(status, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /5 MB/i);
  assert.equal(uploadCalls, 0);
});

test("unauthenticated access returns 401 without calling Cloudinary", async () => {
  uploadCalls = 0;

  const { status, payload } = await postImage({});

  assert.equal(status, 401);
  assert.equal(payload.success, false);
  assert.equal(uploadCalls, 0);
});

test("non-customer roles return 403 without calling Cloudinary", async () => {
  uploadCalls = 0;

  for (const role of ["MANAGER", "ADMIN"]) {
    const { status, payload } = await postImage({ token: tokens[role] });

    assert.equal(status, 403, `${role} should be forbidden`);
    assert.equal(payload.success, false);
    assert.equal(uploadCalls, 0);
  }
});
