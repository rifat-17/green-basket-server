import { ObjectId } from "mongodb";

import {
  deleteProductImage,
  uploadProductImage,
} from "../../services/cloudinary.service.js";
import { getCategoriesCollection } from "../categories/categories.model.js";
import { getStoresCollection } from "../stores/stores.model.js";
import { getProductsCollection } from "./products.model.js";
import {
  validateCategoryId,
  validateDiscountedPrice,
  validatePaginationLimit,
  validatePaginationPage,
  validatePrice,
  validateProductDescription,
  validateProductName,
  validateStockQuantity,
  validateUnit,
} from "./products.validation.js";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function resolveManagerActiveStore(managerIdInput) {
  if (typeof managerIdInput !== "string" || !ObjectId.isValid(managerIdInput)) {
    throw createHttpError(409, "No active store is assigned to this manager");
  }

  const managerId = new ObjectId(managerIdInput);
  const store = await getStoresCollection().findOne({
    managerId,
    isActive: true,
  });

  if (!store) {
    throw createHttpError(409, "No active store is assigned to this manager");
  }

  return store;
}

async function resolveActiveCategory(categoryIdInput) {
  const categoryId = validateCategoryId(categoryIdInput);
  const category = await getCategoriesCollection().findOne({
    _id: categoryId,
    isActive: true,
  });

  if (!category) {
    throw createHttpError(400, "Invalid or inactive category");
  }

  return category;
}

export async function getShopProducts() {
  return getProductsCollection().find({}).sort({ createdAt: -1 }).toArray();
}

export async function getShopProductById(productIdInput) {
  if (typeof productIdInput !== "string" || !ObjectId.isValid(productIdInput)) {
    return null;
  }

  return getProductsCollection().findOne({
    _id: new ObjectId(productIdInput),
  });
}

export async function getMyProducts({ managerId, page, limit } = {}) {
  const currentPage = validatePaginationPage(page);
  const pageLimit = validatePaginationLimit(limit);
  const store = await resolveManagerActiveStore(managerId);
  const filter = { storeId: store._id };
  const productsCollection = getProductsCollection();
  const skip = (currentPage - 1) * pageLimit;

  const [products, total] = await Promise.all([
    productsCollection
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageLimit)
      .toArray(),
    productsCollection.countDocuments(filter),
  ]);

  const totalPages = Math.ceil(total / pageLimit);

  return {
    products,
    pagination: {
      page: currentPage,
      limit: pageLimit,
      total,
      totalPages,
      hasNextPage: currentPage < totalPages,
      hasPreviousPage: currentPage > 1,
    },
  };
}

export async function createProduct({
  managerId,
  body = {},
  imageBuffer,
} = {}) {
  const store = await resolveManagerActiveStore(managerId);

  const name = validateProductName(body.name);
  const description = validateProductDescription(body.description);
  const price = validatePrice(body.price);
  const discountedPrice = validateDiscountedPrice(body.discountedPrice, price);
  const unit = validateUnit(body.unit);
  const stockQuantity = validateStockQuantity(body.stockQuantity);
  const category = await resolveActiveCategory(body.categoryId);

  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw createHttpError(400, "Image file is required");
  }

  const uploadedImage = await uploadProductImage(imageBuffer);
  const now = new Date();

  const product = {
    name,
    description,
    categoryId: category._id,
    categoryName: category.name,
    storeId: store._id,
    storeName: store.name,
    imageUrl: uploadedImage.secure_url,
    imagePublicId: uploadedImage.public_id,
    price,
    discountedPrice,
    unit,
    stockQuantity,
    availability: stockQuantity > 0,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await getProductsCollection().insertOne(product);
    return { ...product, _id: result.insertedId };
  } catch (error) {
    try {
      await deleteProductImage(uploadedImage.public_id);
    } catch (cleanupError) {
      console.error("Failed to clean up uploaded product image", cleanupError);
    }

    const dbError = new Error("Failed to create product", { cause: error });
    dbError.statusCode = 500;
    throw dbError;
  }
}
