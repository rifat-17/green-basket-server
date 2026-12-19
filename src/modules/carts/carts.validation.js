import { ObjectId } from "mongodb";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateCartProductId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError("A valid productId is required");
  }

  return new ObjectId(value.trim());
}

export function validateCartQuantity(value) {
  if (value === undefined || value === null) {
    return 1;
  }

  let quantity;

  if (typeof value === "number") {
    quantity = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    quantity = Number(value.trim());
  } else {
    throw createValidationError("Quantity must be a positive integer");
  }

  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw createValidationError("Quantity must be a positive integer");
  }

  return quantity;
}

export function validateRequiredCartQuantity(value) {
  if (value === undefined || value === null) {
    throw createValidationError("Quantity must be a positive integer");
  }

  return validateCartQuantity(value);
}
