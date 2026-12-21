import { ObjectId } from "mongodb";

import { validatePhone } from "../users/users.validation.js";
import {
  MAX_STORE_ADDRESS_LENGTH,
  MAX_STORE_DESCRIPTION_LENGTH,
  MAX_STORE_EMAIL_LENGTH,
  MAX_STORE_LOGO_LENGTH,
  MAX_STORE_NAME_LENGTH,
} from "./stores.constant.js";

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

function validateOptionalTrimmedText(value, fieldLabel, maxLength) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw createValidationError(`${fieldLabel} must be a string`);
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.length > maxLength) {
    throw createValidationError(
      `${fieldLabel} must not exceed ${maxLength} characters`
    );
  }

  return trimmed;
}

export function validateStoreDescription(value) {
  return validateOptionalTrimmedText(
    value,
    "Description",
    MAX_STORE_DESCRIPTION_LENGTH
  );
}

export function validateStoreAddress(value) {
  return validateOptionalTrimmedText(
    value,
    "Address",
    MAX_STORE_ADDRESS_LENGTH
  );
}

export function validateStoreLogo(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw createValidationError("Logo must be a string");
  }

  const logo = value.trim();

  if (!logo) {
    return null;
  }

  if (logo.length > MAX_STORE_LOGO_LENGTH) {
    throw createValidationError(
      `Logo URL must not exceed ${MAX_STORE_LOGO_LENGTH} characters`
    );
  }

  if (logo.startsWith("/")) {
    if (logo.startsWith("//") || logo === "/" || /\s/.test(logo)) {
      throw createValidationError(
        "Logo must be a valid http(s) URL or relative image path"
      );
    }

    return logo;
  }

  let parsed;

  try {
    parsed = new URL(logo);
  } catch {
    throw createValidationError(
      "Logo must be a valid http(s) URL or relative image path"
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createValidationError(
      "Logo must be a valid http(s) URL or relative image path"
    );
  }

  return logo;
}

export function validateStoreContactNumber(value) {
  const phone = validatePhone(value);
  return phone || null;
}

export function validateStoreEmail(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw createValidationError("Email must be a string");
  }

  const email = value.trim().toLowerCase();

  if (!email) {
    return null;
  }

  if (email.length > MAX_STORE_EMAIL_LENGTH) {
    throw createValidationError(
      `Email must not exceed ${MAX_STORE_EMAIL_LENGTH} characters`
    );
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw createValidationError("Email must be a valid email address");
  }

  return email;
}
