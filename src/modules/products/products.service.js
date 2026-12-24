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
  validateProductId,
  validateProductListQuery,
  validateProductName,
  validateStockQuantity,
  validateUnit,
} from "./products.validation.js";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export async function resolveManagerActiveStore(managerIdInput) {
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

function hasQueryValue(value) {
  return (
    value !== undefined &&
    value !== null &&
    !(typeof value === "string" && value.trim() === "")
  );
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DATE_SORT_SPECS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
};

const PRICE_SORT_DIRECTIONS = {
  "price-low-to-high": 1,
  "price-high-to-low": -1,
};

async function fetchSortedShopProducts(
  productsCollection,
  filter,
  sort,
  { skip, limit } = {}
) {
  const priceDirection = PRICE_SORT_DIRECTIONS[sort];

  if (priceDirection !== undefined) {
    const pipeline = [
      { $match: filter },
      {
        $addFields: {
          _effectivePrice: { $ifNull: ["$discountedPrice", "$price"] },
        },
      },
      { $sort: { _effectivePrice: priceDirection, _id: 1 } },
      { $project: { _effectivePrice: 0 } },
    ];

    if (skip !== undefined) {
      pipeline.push({ $skip: skip });
    }

    if (limit !== undefined) {
      pipeline.push({ $limit: limit });
    }

    return productsCollection.aggregate(pipeline).toArray();
  }

  let cursor = productsCollection
    .find(filter)
    .sort(DATE_SORT_SPECS[sort] ?? DATE_SORT_SPECS.newest);

  if (skip !== undefined) {
    cursor = cursor.skip(skip);
  }

  if (limit !== undefined) {
    cursor = cursor.limit(limit);
  }

  return cursor.toArray();
}

export async function getShopProducts(query = {}) {
  const safeQuery =
    query && typeof query === "object" && !Array.isArray(query) ? query : {};
  const {
    search,
    minPrice,
    maxPrice,
    storeId,
    categoryId,
    availability,
    sort,
    page,
    limit,
  } = validateProductListQuery(safeQuery);
  const paginationRequested =
    hasQueryValue(safeQuery.page) || hasQueryValue(safeQuery.limit);
  const filter = {};

  if (search) {
    const searchRegex = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { name: searchRegex },
      { description: searchRegex },
      { categoryName: searchRegex },
      { storeName: searchRegex },
    ];
  }

  if (minPrice !== undefined || maxPrice !== undefined) {
    const effectivePrice = { $ifNull: ["$discountedPrice", "$price"] };
    const priceConditions = [];

    if (minPrice !== undefined) {
      priceConditions.push({ $gte: [effectivePrice, minPrice] });
    }

    if (maxPrice !== undefined) {
      priceConditions.push({ $lte: [effectivePrice, maxPrice] });
    }

    filter.$expr =
      priceConditions.length === 1
        ? priceConditions[0]
        : { $and: priceConditions };
  }

  if (storeId !== undefined) {
    filter.storeId = storeId;
  }

  if (categoryId !== undefined) {
    filter.categoryId = categoryId;
  }

  if (availability !== undefined) {
    filter.availability = availability;
  }

  const productsCollection = getProductsCollection();

  if (!paginationRequested) {
    return fetchSortedShopProducts(productsCollection, filter, sort);
  }

  const skip = (page - 1) * limit;
  const [products, total] = await Promise.all([
    fetchSortedShopProducts(productsCollection, filter, sort, {
      skip,
      limit,
    }),
    productsCollection.countDocuments(filter),
  ]);
  const totalPages = Math.ceil(total / limit);

  return {
    products,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    },
  };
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

const UPDATABLE_PRODUCT_FIELDS = [
  "name",
  "description",
  "categoryId",
  "price",
  "discountedPrice",
  "unit",
  "stockQuantity",
];

function hasOwnField(body, field) {
  return (
    Object.prototype.hasOwnProperty.call(body, field) &&
    body[field] !== undefined
  );
}

export async function updateProduct({
  managerId,
  productId: productIdInput,
  body = {},
  imageBuffer,
} = {}) {
  const store = await resolveManagerActiveStore(managerId);
  const productId = validateProductId(productIdInput);
  const productsCollection = getProductsCollection();
  const existingProduct = await productsCollection.findOne({
    _id: productId,
  });

  if (!existingProduct) {
    throw createHttpError(404, "Product not found");
  }

  if (String(existingProduct.storeId) !== String(store._id)) {
    throw createHttpError(
      403,
      "You can only update products belonging to your store"
    );
  }

  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const hasImage = Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0;
  const providedFields = UPDATABLE_PRODUCT_FIELDS.filter((field) =>
    hasOwnField(safeBody, field)
  );

  if (providedFields.length === 0 && !hasImage) {
    throw createHttpError(
      400,
      "At least one product field or replacement image is required"
    );
  }

  const updates = {};

  if (hasOwnField(safeBody, "name")) {
    updates.name = validateProductName(safeBody.name);
  }

  if (hasOwnField(safeBody, "description")) {
    updates.description = validateProductDescription(safeBody.description);
  }

  if (hasOwnField(safeBody, "categoryId")) {
    const category = await resolveActiveCategory(safeBody.categoryId);
    updates.categoryId = category._id;
    updates.categoryName = category.name;
  }

  const priceProvided = hasOwnField(safeBody, "price");
  const price = priceProvided
    ? validatePrice(safeBody.price)
    : existingProduct.price;

  if (priceProvided) {
    updates.price = price;
  }

  if (hasOwnField(safeBody, "discountedPrice")) {
    updates.discountedPrice = validateDiscountedPrice(
      safeBody.discountedPrice,
      price
    );
  } else if (
    existingProduct.discountedPrice !== undefined &&
    existingProduct.discountedPrice !== null
  ) {
    const existingDiscount = Number(existingProduct.discountedPrice);

    if (Number.isFinite(existingDiscount) && existingDiscount >= price) {
      throw createHttpError(
        400,
        "Discounted price must be less than the regular price"
      );
    }
  }

  if (hasOwnField(safeBody, "unit")) {
    updates.unit = validateUnit(safeBody.unit);
  }

  if (hasOwnField(safeBody, "stockQuantity")) {
    const stockQuantity = validateStockQuantity(safeBody.stockQuantity);
    updates.stockQuantity = stockQuantity;
    updates.availability = stockQuantity > 0;
  }

  updates.updatedAt = new Date();

  let uploadedImage = null;

  if (hasImage) {
    uploadedImage = await uploadProductImage(imageBuffer);
    updates.imageUrl = uploadedImage.secure_url;
    updates.imagePublicId = uploadedImage.public_id;
  }

  let updatedProduct;

  try {
    updatedProduct = await productsCollection.findOneAndUpdate(
      { _id: productId, storeId: store._id },
      { $set: updates },
      { returnDocument: "after" }
    );

    if (!updatedProduct) {
      throw createHttpError(404, "Product not found");
    }
  } catch (error) {
    if (uploadedImage) {
      try {
        await deleteProductImage(uploadedImage.public_id);
      } catch (cleanupError) {
        console.error(
          "Failed to clean up uploaded product image",
          cleanupError
        );
      }
    }

    if (error?.statusCode) {
      throw error;
    }

    const dbError = new Error("Failed to update product", { cause: error });
    dbError.statusCode = 500;
    throw dbError;
  }

  if (
    uploadedImage &&
    existingProduct.imagePublicId &&
    existingProduct.imagePublicId !== uploadedImage.public_id
  ) {
    try {
      await deleteProductImage(existingProduct.imagePublicId);
    } catch (cleanupError) {
      console.error("Failed to delete replaced product image", cleanupError);
    }
  }

  return updatedProduct;
}

export async function deleteProduct({ managerId, productId: productIdInput } = {}) {
  const store = await resolveManagerActiveStore(managerId);
  const productId = validateProductId(productIdInput);
  const productsCollection = getProductsCollection();
  const existingProduct = await productsCollection.findOne({
    _id: productId,
  });

  if (!existingProduct) {
    throw createHttpError(404, "Product not found");
  }

  if (String(existingProduct.storeId) !== String(store._id)) {
    throw createHttpError(
      403,
      "You can only delete products belonging to your store"
    );
  }

  let result;

  try {
    result = await productsCollection.deleteOne({
      _id: productId,
      storeId: store._id,
    });
  } catch (error) {
    const dbError = new Error("Failed to delete product", { cause: error });
    dbError.statusCode = 500;
    throw dbError;
  }

  if (!result || result.deletedCount === 0) {
    throw createHttpError(404, "Product not found");
  }

  if (existingProduct.imagePublicId) {
    try {
      await deleteProductImage(existingProduct.imagePublicId);
    } catch (cleanupError) {
      console.error(
        "Failed to delete product image from Cloudinary",
        cleanupError
      );
    }
  }

  return existingProduct;
}
