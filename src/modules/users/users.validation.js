import { ObjectId } from "mongodb";

import {
  DEFAULT_USERS_LIMIT,
  DEFAULT_USERS_PAGE,
  MAX_ADDRESS_LENGTH,
  MAX_IMAGE_URL_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PHONE_LENGTH,
  MAX_USERS_LIMIT,
  PROTECTED_PROFILE_FIELDS,
  USER_ROLES,
} from "./users.constant.js";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function validateName(value) {
  if (typeof value !== "string") {
    throw createValidationError("Name is required");
  }

  const name = value.trim();

  if (!name) {
    throw createValidationError("Name is required");
  }

  if (name.length > MAX_NAME_LENGTH) {
    throw createValidationError(
      `Name must not exceed ${MAX_NAME_LENGTH} characters`
    );
  }

  return name;
}

export function validatePhone(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value !== "string") {
    throw createValidationError("Phone must be a string");
  }

  const phone = value.trim();

  if (!phone) {
    return "";
  }

  if (phone.length > MAX_PHONE_LENGTH) {
    throw createValidationError(
      `Phone must not exceed ${MAX_PHONE_LENGTH} characters`
    );
  }

  if (!/^[0-9+\-().\s]+$/.test(phone)) {
    throw createValidationError("Phone contains invalid characters");
  }

  const digitCount = (phone.match(/\d/g) || []).length;

  if (digitCount < 6 || digitCount > 15) {
    throw createValidationError("Phone must contain between 6 and 15 digits");
  }

  return phone;
}

export function validateAddress(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value !== "string") {
    throw createValidationError("Address must be a string");
  }

  const address = value.trim();

  if (address.length > MAX_ADDRESS_LENGTH) {
    throw createValidationError(
      `Address must not exceed ${MAX_ADDRESS_LENGTH} characters`
    );
  }

  return address;
}

export function validateImage(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value !== "string") {
    throw createValidationError("Image must be a string");
  }

  const image = value.trim();

  if (!image) {
    return "";
  }

  if (image.length > MAX_IMAGE_URL_LENGTH) {
    throw createValidationError(
      `Image URL must not exceed ${MAX_IMAGE_URL_LENGTH} characters`
    );
  }

  let parsed;

  try {
    parsed = new URL(image);
  } catch {
    throw createValidationError("Image must be a valid http or https URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createValidationError("Image must be a valid http or https URL");
  }

  return image;
}

/**
 * Validates a profile PATCH payload and returns only the whitelisted fields
 * that were provided. `email` and `role` are protected and rejected outright.
 */
export function validateProfileUpdate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createValidationError("Profile update payload is required");
  }

  for (const field of PROTECTED_PROFILE_FIELDS) {
    if (hasOwn(body, field)) {
      throw createValidationError(`Updating ${field} is not allowed`);
    }
  }

  const updates = {};

  if (hasOwn(body, "name")) {
    updates.name = validateName(body.name);
  }

  if (hasOwn(body, "phone")) {
    updates.phone = validatePhone(body.phone);
  }

  if (hasOwn(body, "address")) {
    updates.address = validateAddress(body.address);
  }

  if (hasOwn(body, "image")) {
    updates.image = validateImage(body.image);
  }

  if (Object.keys(updates).length === 0) {
    throw createValidationError(
      "At least one updatable profile field is required"
    );
  }

  return updates;
}

export function validateStoreManagerId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError("Invalid store manager id");
  }

  return value.trim();
}

export function validateStoreManagerStatusPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createValidationError("Status update payload is required");
  }

  if (!hasOwn(body, "isActive") || typeof body.isActive !== "boolean") {
    throw createValidationError("isActive must be a boolean");
  }

  return { isActive: body.isActive };
}

export function validateUserId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
    throw createValidationError("Invalid user id");
  }

  return value.trim();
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

export function validateUsersPage(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_USERS_PAGE;
  }

  return parsePositiveQueryInteger(value, "Page");
}

export function validateUsersLimit(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_USERS_LIMIT;
  }

  const limit = parsePositiveQueryInteger(value, "Limit");
  return Math.min(limit, MAX_USERS_LIMIT);
}

export function validateUserRolePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createValidationError("Role update payload is required");
  }

  if (typeof body.role !== "string") {
    throw createValidationError("role is required");
  }

  const role = body.role.trim().toUpperCase();

  if (!USER_ROLES.includes(role)) {
    throw createValidationError(
      `role must be one of: ${USER_ROLES.join(", ")}`
    );
  }

  return { role };
}

export function validateUserStatusPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createValidationError("Status update payload is required");
  }

  if (!hasOwn(body, "isActive") || typeof body.isActive !== "boolean") {
    throw createValidationError("isActive must be a boolean");
  }

  return { isActive: body.isActive };
}
