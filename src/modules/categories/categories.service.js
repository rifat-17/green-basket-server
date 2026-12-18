import { getCategoriesCollection } from "./categories.model.js";
import {
  validateCategoryImage,
  validateCategoryIsActive,
  validateCategoryName,
  validateCategorySlug,
} from "./categories.validation.js";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function mapDuplicateKeyError(error) {
  if (error?.code !== 11000) {
    throw error;
  }

  const field = Object.keys(error.keyPattern || error.keyValue || {})[0];

  if (field === "slug") {
    throw createHttpError(409, "A category with this slug already exists");
  }

  if (field === "name") {
    throw createHttpError(409, "A category with this name already exists");
  }

  throw createHttpError(409, "Category already exists");
}

export async function getActiveCategories() {
  return getCategoriesCollection()
    .find({ isActive: true })
    .sort({ name: 1 })
    .toArray();
}

export async function createCategory({ name, slug, image, isActive } = {}) {
  const normalizedName = validateCategoryName(name);
  const normalizedSlug = validateCategorySlug(slug);
  const normalizedImage = validateCategoryImage(image);
  const active = validateCategoryIsActive(isActive);

  const now = new Date();
  const category = {
    name: normalizedName,
    slug: normalizedSlug,
    image: normalizedImage,
    isActive: active,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await getCategoriesCollection().insertOne(category);
    return { ...category, _id: result.insertedId };
  } catch (error) {
    return mapDuplicateKeyError(error);
  }
}
