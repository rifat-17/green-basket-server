import test from "node:test";
import assert from "node:assert/strict";

import { createDatabaseInitializer } from "../src/config/db-initialization.js";

test("concurrent callers share one initialization attempt", async () => {
  const calls = [];
  let releaseConnect;
  const connectGate = new Promise((resolve) => {
    releaseConnect = resolve;
  });

  const initialize = createDatabaseInitializer({
    steps: [
      async () => {
        calls.push("connect");
        await connectGate;
      },
      async () => {
        calls.push("ensure-indexes");
      },
    ],
  });

  const first = initialize();
  const second = initialize();
  const third = initialize();

  assert.strictEqual(first, second);
  assert.strictEqual(second, third);

  releaseConnect();
  await Promise.all([first, second, third]);

  assert.deepEqual(calls, ["connect", "ensure-indexes"]);
});

test("successful initialization is reused by later callers", async () => {
  let connectCalls = 0;
  let ensureCalls = 0;

  const initialize = createDatabaseInitializer({
    steps: [
      async () => {
        connectCalls += 1;
      },
      async () => {
        ensureCalls += 1;
      },
    ],
  });

  await initialize();
  const resolvedPromise = initialize();
  await resolvedPromise;
  await initialize();

  assert.strictEqual(connectCalls, 1);
  assert.strictEqual(ensureCalls, 1);
  assert.strictEqual(initialize(), resolvedPromise);
});

test("failed initialization resets the cache and retries on a later call", async () => {
  let attempts = 0;
  let shouldFail = true;

  const initialize = createDatabaseInitializer({
    steps: [
      async () => {
        attempts += 1;
        if (shouldFail) {
          throw new Error("initialization failed");
        }
      },
    ],
  });

  const first = initialize();
  const second = initialize();
  assert.strictEqual(first, second);

  const [firstResult, secondResult] = await Promise.allSettled([
    first,
    second,
  ]);
  assert.strictEqual(firstResult.status, "rejected");
  assert.strictEqual(secondResult.status, "rejected");
  assert.strictEqual(attempts, 1);

  shouldFail = false;
  await initialize();
  await initialize();

  assert.strictEqual(attempts, 2);
});
