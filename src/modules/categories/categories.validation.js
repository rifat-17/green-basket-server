import {
  MAX_CATEGORY_IMAGE_LENGTH,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_CATEGORY_SLUG_LENGTH,
} from "./categories.constant.js";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateCategoryName(value) {
  if (typeof value !== "string") {
    throw createValidationError("Category name is required");
  }

  const name = value.trim();

  if (!name) {
    throw createValidationError("Category name is required");
  }

  if (name.length > MAX_CATEGORY_NAME_LENGTH) {
    throw createValidationError(
      `Category name must not exceed ${MAX_CATEGORY_NAME_LENGTH} characters`
    );
  }

  return name;
}

export function validateCategorySlug(value) {
  if (typeof value !== "string") {
    throw createValidationError("Category slug is required");
  }

  const slug = value.trim().toLowerCase();

  if (!slug) {
    throw createValidationError("Category slug is required");
  }

  if (slug.length > MAX_CATEGORY_SLUG_LENGTH) {
    throw createValidationError(
      `Category slug must not exceed ${MAX_CATEGORY_SLUG_LENGTH} characters`
    );
  }

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw createValidationError(
      "Category slug must contain only lowercase letters, numbers and single hyphens"
    );
  }

  return slug;
}

export function validateCategoryImage(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (typeof value !== "string") {
    throw createValidationError("Category image must be a string");
  }

  const image = value.trim();

  if (!image) {
    return null;
  }

  if (image.length > MAX_CATEGORY_IMAGE_LENGTH) {
    throw createValidationError(
      `Category image must not exceed ${MAX_CATEGORY_IMAGE_LENGTH} characters`
    );
  }

  return image;
}

export function validateCategoryIsActive(value) {
  if (value === undefined) {
    return true;
  }

  if (typeof value !== "boolean") {
    throw createValidationError("isActive must be a boolean");
  }

  return value;
}
