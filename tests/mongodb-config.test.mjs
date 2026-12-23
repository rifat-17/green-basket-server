import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveMongoDatabaseName,
  resolveMongoUri,
} from "../src/config/mongodb.config.js";

test("uses greenBasket as the default database name", () => {
  assert.equal(resolveMongoDatabaseName(undefined), "greenBasket");
  assert.equal(resolveMongoDatabaseName(""), "greenBasket");
});

test("uses configured MONGODB_DB_NAME consistently and trims surrounding whitespace", () => {
  assert.equal(resolveMongoDatabaseName("green_basket-e2e"), "green_basket-e2e");
  assert.equal(resolveMongoDatabaseName("  sample_db  "), "sample_db");
});

test("fails clearly for invalid database names", () => {
  for (const value of ["   ", "bad/name", "bad name", "bad.name", "bad$name", "x".repeat(64)]) {
    assert.throws(
      () => resolveMongoDatabaseName(value),
      /Invalid MongoDB configuration: MONGODB_DB_NAME/
    );
  }
});

test("validates MONGODB_URI without exposing credentials in errors", () => {
  assert.equal(
    resolveMongoUri("mongodb+srv://user:secret-pass@example.mongodb.net/?retryWrites=true"),
    "mongodb+srv://user:secret-pass@example.mongodb.net/?retryWrites=true"
  );

  for (const value of [undefined, "", "   ", "not-a-mongodb-uri"]) {
    assert.throws(
      () => resolveMongoUri(value),
      (error) => {
        assert.match(
          error.message,
          /Invalid MongoDB configuration: MONGODB_URI/
        );
        assert.doesNotMatch(error.message, /secret|password|credential/i);
        return true;
      }
    );
  }

  assert.throws(
    () => resolveMongoUri("postgres://user:secret-pass@example.com/db"),
    (error) => !String(error.message).includes("secret-pass")
  );
});
