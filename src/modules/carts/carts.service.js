import { ObjectId } from "mongodb";

import { getProductsCollection } from "../products/products.model.js";
import { getCartsCollection } from "./carts.model.js";
import {
  validateCartProductId,
  validateCartQuantity,
  validateRequiredCartQuantity,
} from "./carts.validation.js";

const MAX_CART_UPDATE_ATTEMPTS = 5;

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function toPositiveNumber(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function getEffectivePrice(product) {
  const price = toPositiveNumber(product?.price);
  const discountedPrice = toPositiveNumber(product?.discountedPrice);

  if (discountedPrice !== null && (price === null || discountedPrice < price)) {
    return discountedPrice;
  }

  return price ?? 0;
}

function getUnavailableReason(product, quantity) {
  if (!product) {
    return "Product no longer exists";
  }

  if (product.availability !== true) {
    return "Product is no longer available";
  }

  const stockQuantity = toPositiveNumber(product.stockQuantity);

  if (stockQuantity === null) {
    return "Product is out of stock";
  }

  if (quantity > stockQuantity) {
    return "Insufficient stock for the requested quantity";
  }

  return null;
}

function mapCartItem(cartItem, product) {
  const productId = String(cartItem.productId);
  const quantity = Number(cartItem.quantity);
  const safeQuantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 0;

  if (!product) {
    return {
      productId,
      name: null,
      imageUrl: null,
      storeName: null,
      price: null,
      discountedPrice: null,
      unit: null,
      quantity: safeQuantity,
      stockQuantity: 0,
      availability: false,
      subtotal: 0,
      isAvailable: false,
      unavailableReason: "Product no longer exists",
    };
  }

  const price = toPositiveNumber(product.price);
  const discountedPrice = toPositiveNumber(product.discountedPrice);
  const stockQuantityValue = Number(product.stockQuantity);
  const stockQuantity = Number.isFinite(stockQuantityValue)
    ? Math.max(0, stockQuantityValue)
    : 0;
  const effectivePrice = getEffectivePrice(product);
  const unavailableReason = getUnavailableReason(product, safeQuantity);

  return {
    productId,
    name: typeof product.name === "string" ? product.name : null,
    imageUrl: typeof product.imageUrl === "string" ? product.imageUrl : null,
    storeName: typeof product.storeName === "string" ? product.storeName : null,
    price,
    discountedPrice:
      discountedPrice !== null && (price === null || discountedPrice < price)
        ? discountedPrice
        : null,
    unit: typeof product.unit === "string" ? product.unit : null,
    quantity: safeQuantity,
    stockQuantity,
    availability: product.availability === true,
    subtotal: roundCurrency(effectivePrice * safeQuantity),
    isAvailable: unavailableReason === null,
    unavailableReason,
  };
}

export function resolveUserId(userIdInput) {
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

function createEmptyCart() {
  return {
    items: [],
    totalQuantity: 0,
    totalPrice: 0,
    createdAt: null,
    updatedAt: null,
  };
}

export async function getMyCart({ userId: userIdInput } = {}) {
  const userId = resolveUserId(userIdInput);
  const cart = await getCartsCollection().findOne({ userId });

  if (!cart) {
    return createEmptyCart();
  }

  const cartItems = Array.isArray(cart.items) ? cart.items : [];
  const productIds = cartItems
    .map((item) => item?.productId)
    .filter((productId) => productId instanceof ObjectId);

  const products = productIds.length
    ? await getProductsCollection()
        .find({ _id: { $in: productIds } })
        .toArray()
    : [];
  const productsById = new Map(
    products.map((product) => [String(product._id), product])
  );

  const items = cartItems.map((item) =>
    mapCartItem(item, productsById.get(String(item?.productId)))
  );

  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const totalPrice = roundCurrency(
    items.reduce((sum, item) => sum + item.subtotal, 0)
  );

  return {
    items,
    totalQuantity,
    totalPrice,
    createdAt: cart.createdAt ?? null,
    updatedAt: cart.updatedAt ?? null,
  };
}

export async function updateCartItemQuantity({
  userId: userIdInput,
  productId: productIdInput,
  body = {},
} = {}) {
  const userId = resolveUserId(userIdInput);
  const productId = validateCartProductId(productIdInput);
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const quantity = validateRequiredCartQuantity(safeBody.quantity);

  const cartsCollection = getCartsCollection();
  const cart = await cartsCollection.findOne({ userId });

  if (!cart) {
    throw createHttpError(404, "Cart not found");
  }

  const cartItems = Array.isArray(cart.items) ? cart.items : [];
  const hasCartItem = cartItems.some(
    (item) => String(item?.productId) === String(productId)
  );

  if (!hasCartItem) {
    throw createHttpError(404, "Product not found in cart");
  }

  const product = await getProductsCollection().findOne({ _id: productId });

  if (!product) {
    throw createHttpError(404, "Product no longer exists");
  }

  if (product.availability !== true) {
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

  // Atomically set the absolute quantity only on the matching item so
  // concurrent updates cannot corrupt other items or the cart document.
  const updatedCart = await cartsCollection.findOneAndUpdate(
    { userId, "items.productId": productId },
    {
      $set: { "items.$.quantity": quantity, updatedAt: new Date() },
    },
    { returnDocument: "after" }
  );

  if (!updatedCart) {
    const currentCart = await cartsCollection.findOne({ userId });
    if (!currentCart) {
      throw createHttpError(404, "Cart not found");
    }
    throw createHttpError(404, "Product not found in cart");
  }

  return getMyCart({ userId });
}

export async function removeCartItem({
  userId: userIdInput,
  productId: productIdInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const productId = validateCartProductId(productIdInput);
  const cartsCollection = getCartsCollection();

  // Atomically remove only the matching product from the authenticated
  // customer's cart. The filter requires the item to be present so a missing
  // cart and a missing cart item can be reported separately.
  const updatedCart = await cartsCollection.findOneAndUpdate(
    { userId, "items.productId": productId },
    {
      $pull: { items: { productId } },
      $set: { updatedAt: new Date() },
    },
    { returnDocument: "after" }
  );

  if (!updatedCart) {
    const existingCart = await cartsCollection.findOne(
      { userId },
      { projection: { _id: 1 } }
    );

    if (!existingCart) {
      throw createHttpError(404, "Cart not found");
    }

    throw createHttpError(404, "Product not found in cart");
  }

  return getMyCart({ userId });
}
