import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ObjectId } from "mongodb";

import app from "../src/app.js";
import { client, connectToMongoDB, db } from "../src/config/db.js";

const TEST_PREFIX = `public-stores-test-${Date.now()}-`;

let apiServer;
let apiBaseUrl;
const createdStoreIds = [];

function testStoreName(label) {
  return `${TEST_PREFIX}${label}`;
}

async function request(path) {
  const response = await fetch(`${apiBaseUrl}${path}`);
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

before(async () => {
  await connectToMongoDB();

  const now = new Date();
  const docs = [
    {
      name: testStoreName("Charlie"),
      description: "Charlie description",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      name: testStoreName("Alpha"),
      description: "Alpha description",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      name: testStoreName("Bravo"),
      description: "Bravo description",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      name: testStoreName("Legacy Active"),
      description: "Missing isActive defaults to active",
      createdAt: now,
      updatedAt: now,
    },
    {
      name: testStoreName("Inactive"),
      description: "Should not be returned",
      isActive: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const result = await db.collection("stores").insertMany(docs);
  createdStoreIds.push(...Object.values(result.insertedIds));

  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (createdStoreIds.length > 0) {
    await db
      .collection("stores")
      .deleteMany({ _id: { $in: createdStoreIds.map((id) => new ObjectId(id)) } });
  }

  if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
  await client.close();
});

test("GET /api/v1/stores is publicly accessible and returns only active stores", async () => {
  const { status, payload } = await request("/api/v1/stores");

  assert.equal(status, 200);
  assert.equal(payload.success, true);
  assert.ok(Array.isArray(payload.data));

  const names = payload.data.map((store) => store.name);
  assert.ok(names.includes(testStoreName("Alpha")));
  assert.ok(names.includes(testStoreName("Bravo")));
  assert.ok(names.includes(testStoreName("Charlie")));
  assert.ok(names.includes(testStoreName("Legacy Active")));
  assert.ok(!names.includes(testStoreName("Inactive")));
});

test("GET /api/v1/stores returns only id, _id, and name fields", async () => {
  const { status, payload } = await request("/api/v1/stores");

  assert.equal(status, 200);

  const testStores = payload.data.filter((store) =>
    String(store.name).startsWith(TEST_PREFIX)
  );
  assert.ok(testStores.length >= 4);

  for (const store of testStores) {
    assert.deepEqual(Object.keys(store).sort(), ["_id", "id", "name"]);
    assert.equal(store.id, store._id);
    assert.ok(ObjectId.isValid(store._id));
    assert.equal(typeof store.name, "string");
  }
});

test("GET /api/v1/stores sorts stores alphabetically by name", async () => {
  const { status, payload } = await request("/api/v1/stores");

  assert.equal(status, 200);

  const testStoreNames = payload.data
    .map((store) => String(store.name))
    .filter((name) => name.startsWith(TEST_PREFIX));

  assert.deepEqual(testStoreNames, [
    testStoreName("Alpha"),
    testStoreName("Bravo"),
    testStoreName("Charlie"),
    testStoreName("Legacy Active"),
  ]);
});
