const DEFAULT_DATABASE_NAME = "greenBasket";
const DATABASE_NAME_MAX_BYTES = 63;
const INVALID_DATABASE_NAME_CHARACTERS = /[/\\. "$*<>:|?\s\u0000]/;

export function resolveMongoDatabaseName(value = process.env.MONGODB_DB_NAME) {
  if (value === undefined || value === "") {
    return DEFAULT_DATABASE_NAME;
  }

  if (typeof value !== "string") {
    throw new Error(
      "Invalid MongoDB configuration: MONGODB_DB_NAME must be a string."
    );
  }

  const databaseName = value.trim();

  if (!databaseName) {
    throw new Error(
      "Invalid MongoDB configuration: MONGODB_DB_NAME must not be blank."
    );
  }

  if (
    INVALID_DATABASE_NAME_CHARACTERS.test(databaseName) ||
    new TextEncoder().encode(databaseName).length > DATABASE_NAME_MAX_BYTES
  ) {
    throw new Error(
      "Invalid MongoDB configuration: MONGODB_DB_NAME must be at most 63 bytes and cannot contain spaces or any of / \\ . \" $ * < > : | ?"
    );
  }

  return databaseName;
}

export function resolveMongoUri(value = process.env.MONGODB_URI) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(
      "Invalid MongoDB configuration: MONGODB_URI is required."
    );
  }

  const mongoUri = value.trim();

  if (!/^mongodb(\+srv)?:\/\/\S+$/i.test(mongoUri)) {
    throw new Error(
      "Invalid MongoDB configuration: MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string."
    );
  }

  return mongoUri;
}
