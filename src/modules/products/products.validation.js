import { ObjectId } from "mongodb";

import {
  DEFAULT_PRODUCTS_LIMIT,
  DEFAULT_PRODUCTS_PAGE,
  DEFAULT_PRODUCTS_SORT,
  MAX_PRODUCTS_LIMIT,
  MAX_PRODUCT_DESCRIPTION_LENGTH,
  MAX_PRODUCT_NAME_LENGTH,
  MAX_PRODUCT_UNIT_LENGTH,
  PRODUCT_SORT_VALUES,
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

function parseOptionalNonNegativeNumber(value, fieldName) {
  if (isBlank(value)) {
    return undefined;
  }

  if (typeof value !== "string" && typeof value !== "number") {
    throw createValidationError(
      `${fieldName} must be a finite non-negative number`
    );
  }

  const number =
    typeof value === "number" ? value : Number(value.trim());

  if (!Number.isFinite(number) || number < 0) {
    throw createValidationError(
      `${fieldName} must be a finite non-negative number`
    );
  }

  return number;
}

function parseOptionalBooleanQuery(value, fieldName) {
  if (isBlank(value)) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw createValidationError(`${fieldName} must be "true" or "false"`);
  }

  const normalized = value.trim();

  if (normalized !== "true" && normalized !== "false") {
    throw createValidationError(`${fieldName} must be "true" or "false"`);
  }

  return normalized === "true";
}

function parseOptionalObjectIdQuery(value, fieldName) {
  if (isBlank(value)) {
    return undefined;
  }

  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError(`A valid ${fieldName} is required`);
  }

  return new ObjectId(value.trim());
}

export function validateProductSort(value) {
  if (isBlank(value)) {
    return DEFAULT_PRODUCTS_SORT;
  }

  if (typeof value !== "string") {
    throw createValidationError(
      `Sort must be one of: ${PRODUCT_SORT_VALUES.join(", ")}`
    );
  }

  const sort = value.trim();

  if (!PRODUCT_SORT_VALUES.includes(sort)) {
    throw createValidationError(
      `Sort must be one of: ${PRODUCT_SORT_VALUES.join(", ")}`
    );
  }

  return sort;
}

export function validateProductListQuery(query = {}) {
  const safeQuery =
    query && typeof query === "object" && !Array.isArray(query) ? query : {};
  const page = validatePaginationPage(safeQuery.page);
  const limit = validatePaginationLimit(safeQuery.limit);
  const sort = validateProductSort(safeQuery.sort);

  let search;

  if (!isBlank(safeQuery.search)) {
    if (typeof safeQuery.search !== "string") {
      throw createValidationError("Search must be a string");
    }

    const trimmedSearch = safeQuery.search.trim();
    search = trimmedSearch || undefined;
  }

  const minPrice = parseOptionalNonNegativeNumber(
    safeQuery.minPrice,
    "Minimum price"
  );
  const maxPrice = parseOptionalNonNegativeNumber(
    safeQuery.maxPrice,
    "Maximum price"
  );

  if (
    minPrice !== undefined &&
    maxPrice !== undefined &&
    minPrice > maxPrice
  ) {
    throw createValidationError(
      "Minimum price must not be greater than maximum price"
    );
  }

  const storeId = parseOptionalObjectIdQuery(safeQuery.storeId, "storeId");
  const categoryId = parseOptionalObjectIdQuery(
    safeQuery.categoryId,
    "categoryId"
  );
  const availability = parseOptionalBooleanQuery(
    safeQuery.availability,
    "Availability"
  );

  return {
    search,
    minPrice,
    maxPrice,
    storeId,
    categoryId,
    availability,
    sort,
    page,
    limit,
  };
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
