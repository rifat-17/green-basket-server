import "dotenv/config";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import express from "express";

import {
  getCloudinaryClient,
  getCloudinaryConfig,
} from "../src/config/cloudinary.config.js";
import { errorHandler } from "../src/middlewares/error.middleware.js";
import {
  MAX_IMAGE_SIZE_BYTES,
  uploadSingleImage,
} from "../src/middlewares/upload.middleware.js";
import { uploadProductImage } from "../src/services/cloudinary.service.js";

const CLOUDINARY_KEYS = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
];

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

let server;
let baseUrl;

async function postImage({ field = "image", buffer, type, filename = "test.bin" }) {
  const form = new FormData();
  if (buffer !== undefined) {
    form.append(field, new Blob([buffer], { type }), filename);
  }

  const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: form });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  const app = express();

  app.post(
    "/upload",
    uploadSingleImage("image"),
    async (req, res, next) => {
      try {
        const uploaded = await uploadProductImage(req.file?.buffer);
        res.status(201).json({ success: true, message: "Image uploaded", data: uploaded });
      } catch (error) {
        next(error);
      }
    }
  );

  app.use(errorHandler);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("rejects missing file with 400", async () => {
  const form = new FormData();
  const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: form });
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.deepEqual(payload, { success: false, message: "Image file is required" });
});

test("rejects unsupported file types with 400", async () => {
  const { status, payload } = await postImage({
    buffer: Buffer.from("not an image"),
    type: "text/plain",
    filename: "notes.txt",
  });

  assert.equal(status, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /JPEG, PNG and WebP/);
});

test("rejects images larger than 5 MB with 400", async () => {
  const { status, payload } = await postImage({
    buffer: Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1),
    type: "image/png",
    filename: "large.png",
  });

  assert.equal(status, 400);
  assert.equal(payload.success, false);
  assert.match(payload.message, /5 MB/);
});

test("reports missing Cloudinary credentials without leaking values", async () => {
  const saved = Object.fromEntries(CLOUDINARY_KEYS.map((key) => [key, process.env[key]]));

  try {
    for (const key of CLOUDINARY_KEYS) delete process.env[key];

    const config = getCloudinaryConfig();
    assert.equal(config.configured, false);
    assert.deepEqual(config.missing, CLOUDINARY_KEYS);

    const { status, payload } = await postImage({
      buffer: TINY_PNG,
      type: "image/png",
      filename: "tiny.png",
    });

    assert.equal(status, 500);
    assert.equal(payload.success, false);
    assert.match(payload.message, /Image upload is not configured/);
    for (const key of CLOUDINARY_KEYS) {
      assert.match(payload.message, new RegExp(key));
    }
  } finally {
    for (const key of CLOUDINARY_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("accepts JPEG, PNG and WebP files", async () => {
  const saved = Object.fromEntries(CLOUDINARY_KEYS.map((key) => [key, process.env[key]]));

  try {
    for (const key of CLOUDINARY_KEYS) delete process.env[key];

    for (const [type, filename] of [
      ["image/jpeg", "photo.jpg"],
      ["image/png", "photo.png"],
      ["image/webp", "photo.webp"],
    ]) {
      const { status, payload } = await postImage({
        buffer: TINY_PNG,
        type,
        filename,
      });

      // Passed upload validation; fails later only because credentials are absent.
      assert.equal(status, 500);
      assert.match(payload.message, /Image upload is not configured/);
    }
  } finally {
    for (const key of CLOUDINARY_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test(
  "uploads a real image to Cloudinary when credentials are configured",
  { skip: !getCloudinaryConfig().configured && "Cloudinary credentials not configured" },
  async () => {
    const { status, payload } = await postImage({
      buffer: TINY_PNG,
      type: "image/png",
      filename: "greenbasket-upload-test.png",
    });

    assert.equal(status, 201);
    assert.equal(payload.success, true);
    assert.match(payload.data.secure_url, /^https:\/\/res\.cloudinary\.com\//);
    assert.match(payload.data.public_id, /^greenbasket\/products\//);

    try {
      await getCloudinaryClient().uploader.destroy(payload.data.public_id);
    } catch {
      // Cleanup is best-effort in the test environment.
    }
  }
);
