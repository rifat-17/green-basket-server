import { ObjectId } from "mongodb";

import { getProductsCollection } from "../products/products.model.js";
import { getCartsCollection } from "./carts.model.js";
import {
  validateCartProductId,
  validateCartQuantity,
} from "./carts.validation.js";

const MAX_CART_UPDATE_ATTEMPTS = 5;

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function resolveUserId(userIdInput) {
  const value =
    typeof userIdInput === "string"
      ? userIdInput.trim()
      : userIdInput instanceof ObjectId
        ? userIdInput.toHexString()
        : "";

  if (!ObjectId.isValid(value)) {
    throw createHttpError(401, "Authentication required");
  }

  return new ObjectId(value);
}

export async function addItemToCart({ userId: userIdInput, body = {} } = {}) {
  const userId = resolveUserId(userIdInput);
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const productId = validateCartProductId(safeBody.productId);
  const quantity = validateCartQuantity(safeBody.quantity);

  const product = await getProductsCollection().findOne({ _id: productId });

  if (!product) {
    throw createHttpError(404, "Product not found");
  }

  if (!product.availability) {
    throw createHttpError(400, "Product is currently unavailable");
  }

  const stockQuantity = Number(product.stockQuantity);

  if (!Number.isFinite(stockQuantity) || stockQuantity <= 0) {
    throw createHttpError(400, "Product is out of stock");
  }

  if (quantity > stockQuantity) {
    throw createHttpError(
      400,
      "Insufficient stock for the requested quantity"
    );
  }

  const cartsCollection = getCartsCollection();

  for (let attempt = 0; attempt < MAX_CART_UPDATE_ATTEMPTS; attempt += 1) {
    const now = new Date();

    // Atomically increment an existing item only while the resulting quantity
    // stays within the current product stock.
    const incrementedCart = await cartsCollection.findOneAndUpdate(
      {
        userId,
        items: {
          $elemMatch: {
            productId,
            quantity: { $lte: stockQuantity - quantity },
          },
        },
      },
      {
        $inc: { "items.$.quantity": quantity },
        $set: { updatedAt: now },
      },
      { returnDocument: "after" }
    );

    if (incrementedCart) {
      return incrementedCart;
    }

    const existingCart = await cartsCollection.findOne({ userId });
    const existingItem = Array.isArray(existingCart?.items)
      ? existingCart.items.find(
          (item) => String(item.productId) === String(productId)
        )
      : null;

    if (existingItem) {
      const currentQuantity = Number(existingItem.quantity);

      if (
        !Number.isFinite(currentQuantity) ||
        currentQuantity + quantity > stockQuantity
      ) {
        throw createHttpError(
          400,
          "Insufficient stock for the requested quantity"
        );
      }

      // The item changed concurrently but still has stock room; retry the
      // atomic increment against the latest state.
      continue;
    }

    try {
      // Add the item only when it is not already present. The unique userId
      // index safely rejects concurrent creation attempts so we can retry.
      const pushedCart = await cartsCollection.findOneAndUpdate(
        { userId, "items.productId": { $ne: productId } },
        {
          $push: { items: { productId, quantity } },
          $set: { updatedAt: now },
          $setOnInsert: { userId, createdAt: now },
        },
        { upsert: true, returnDocument: "after" }
      );

      if (pushedCart) {
        return pushedCart;
      }
    } catch (error) {
      if (error?.code !== 11000) {
        const dbError = new Error("Failed to update cart", { cause: error });
        dbError.statusCode = 500;
        throw dbError;
      }
    }
  }

  throw createHttpError(
    409,
    "Cart was updated concurrently. Please try again."
  );
}
