import { ObjectId } from "mongodb";

import { MAX_STORE_NAME_LENGTH } from "./stores.constant.js";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateStoreName(value) {
  if (typeof value !== "string") {
    throw createValidationError("Store name is required");
  }

  const name = value.trim();

  if (!name) {
    throw createValidationError("Store name is required");
  }

  if (name.length > MAX_STORE_NAME_LENGTH) {
    throw createValidationError(
      `Store name must not exceed ${MAX_STORE_NAME_LENGTH} characters`
    );
  }

  return name;
}

export function validateStoreId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value)) {
    throw createValidationError("Invalid store id");
  }

  return new ObjectId(value);
}

export function validateManagerId(value, { allowNull = false } = {}) {
  if (allowNull && value === null) {
    return null;
  }

  if (typeof value !== "string" || !ObjectId.isValid(value)) {
    throw createValidationError("A valid managerId is required");
  }

  return new ObjectId(value);
}

export function validateIsActive(value) {
  if (value === undefined) {
    return true;
  }

  if (typeof value !== "boolean") {
    throw createValidationError("isActive must be a boolean");
  }

  return value;
}
