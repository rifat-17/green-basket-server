import { ObjectId } from "mongodb";

import {
  DEFAULT_PRODUCTS_LIMIT,
  DEFAULT_PRODUCTS_PAGE,
  MAX_PRODUCTS_LIMIT,
  MAX_PRODUCT_DESCRIPTION_LENGTH,
  MAX_PRODUCT_NAME_LENGTH,
  MAX_PRODUCT_UNIT_LENGTH,
} from "./products.constant.js";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function isBlank(value) {
  return value === undefined || value === null || (typeof value === "string" && !value.trim());
}

function parseNumber(value) {
  if (isBlank(value)) {
    return null;
  }

  if (typeof value === "string" && value.trim() === "") {
    return null;
  }

  const number = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(number) ? number : null;
}

export function validateProductName(value) {
  if (typeof value !== "string") {
    throw createValidationError("Product name is required");
  }

  const name = value.trim();

  if (!name) {
    throw createValidationError("Product name is required");
  }

  if (name.length > MAX_PRODUCT_NAME_LENGTH) {
    throw createValidationError(
      `Product name must not exceed ${MAX_PRODUCT_NAME_LENGTH} characters`
    );
  }

  return name;
}

export function validateProductDescription(value) {
  if (typeof value !== "string") {
    throw createValidationError("Product description is required");
  }

  const description = value.trim();

  if (!description) {
    throw createValidationError("Product description is required");
  }

  if (description.length > MAX_PRODUCT_DESCRIPTION_LENGTH) {
    throw createValidationError(
      `Product description must not exceed ${MAX_PRODUCT_DESCRIPTION_LENGTH} characters`
    );
  }

  return description;
}

export function validateProductId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError("A valid product ID is required");
  }

  return new ObjectId(value.trim());
}

export function validateCategoryId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError("A valid categoryId is required");
  }

  return new ObjectId(value.trim());
}

export function validatePrice(value) {
  const price = parseNumber(value);

  if (price === null || price <= 0) {
    throw createValidationError("Price must be a positive number");
  }

  return price;
}

export function validateDiscountedPrice(value, price) {
  if (isBlank(value)) {
    return null;
  }

  const discountedPrice = parseNumber(value);

  if (discountedPrice === null || discountedPrice <= 0) {
    throw createValidationError(
      "Discounted price must be a positive number"
    );
  }

  if (discountedPrice >= price) {
    throw createValidationError(
      "Discounted price must be less than the regular price"
    );
  }

  return discountedPrice;
}

export function validateUnit(value) {
  if (typeof value !== "string") {
    throw createValidationError("Unit is required");
  }

  const unit = value.trim();

  if (!unit) {
    throw createValidationError("Unit is required");
  }

  if (unit.length > MAX_PRODUCT_UNIT_LENGTH) {
    throw createValidationError(
      `Unit must not exceed ${MAX_PRODUCT_UNIT_LENGTH} characters`
    );
  }

  return unit;
}

function parsePositiveQueryInteger(value, fieldName) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw createValidationError(`${fieldName} must be a positive integer`);
  }

  const parsed = Number(value.trim());

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw createValidationError(`${fieldName} must be a positive integer`);
  }

  return parsed;
}

export function validatePaginationPage(value) {
  if (isBlank(value)) {
    return DEFAULT_PRODUCTS_PAGE;
  }

  return parsePositiveQueryInteger(value, "Page");
}

export function validatePaginationLimit(value) {
  if (isBlank(value)) {
    return DEFAULT_PRODUCTS_LIMIT;
  }

  const limit = parsePositiveQueryInteger(value, "Limit");

  return Math.min(limit, MAX_PRODUCTS_LIMIT);
}

export function validateStockQuantity(value) {
  let stockQuantity;

  if (typeof value === "number") {
    stockQuantity = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    stockQuantity = Number(value.trim());
  } else {
    throw createValidationError(
      "Stock quantity must be a non-negative integer"
    );
  }

  if (
    !Number.isSafeInteger(stockQuantity) ||
    stockQuantity < 0
  ) {
    throw createValidationError(
      "Stock quantity must be a non-negative integer"
    );
  }

  return stockQuantity;
}
