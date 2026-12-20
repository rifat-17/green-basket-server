import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";

import { getCartsCollection } from "../carts/carts.model.js";
import { resolveUserId } from "../carts/carts.service.js";
import { getProductsCollection } from "../products/products.model.js";
import { ORDER_STATUS, PAYMENT_STATUS } from "./orders.constant.js";
import { getOrdersCollection } from "./orders.model.js";
import { validateDeliveryInfo } from "./orders.validation.js";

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

function resolveOrderId(orderIdInput) {
  if (orderIdInput instanceof ObjectId) {
    return orderIdInput;
  }

  if (typeof orderIdInput !== "string" || !ObjectId.isValid(orderIdInput)) {
    throw createHttpError(400, "Invalid orderId");
  }

  return new ObjectId(orderIdInput);
}

function getDeliveryInfoInput(body) {
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};

  return Object.prototype.hasOwnProperty.call(safeBody, "deliveryInfo")
    ? safeBody.deliveryInfo
    : safeBody;
}

const orderMutationLocks = new Map();

async function withOrderMutationLock(lockKey, task) {
  const previous = orderMutationLocks.get(lockKey) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);

  orderMutationLocks.set(lockKey, queued);

  await previous;

  try {
    return await task();
  } finally {
    release();

    if (orderMutationLocks.get(lockKey) === queued) {
      orderMutationLocks.delete(lockKey);
    }
  }
}

function getOrderItemSignature(items) {
  if (!Array.isArray(items)) {
    return "";
  }

  return items
    .map((item) =>
      [
        String(item?.productId),
        Number(item?.quantity),
        Number(item?.price),
        Number(item?.subtotal),
      ].join(":")
    )
    .sort()
    .join("|");
}

function buildCartFingerprint(items) {
  return createHash("sha256")
    .update(getOrderItemSignature(items))
    .digest("hex");
}

function areOrderItemsMatching(orderItems, currentItems) {
  return (
    getOrderItemSignature(orderItems) === getOrderItemSignature(currentItems)
  );
}

function toOrderResponse(order) {
  const { cartFingerprint: _cartFingerprint, ...response } = order;
  return response;
}

async function findReusablePendingOrder(ordersCollection, userId, items) {
  const pendingOrders = await ordersCollection
    .find(
      {
        userId,
        orderStatus: ORDER_STATUS.PENDING,
        paymentStatus: PAYMENT_STATUS.UNPAID,
      },
      { projection: { _id: 1, items: 1 } }
    )
    .sort({ createdAt: -1 })
    .toArray();

  return (
    pendingOrders.find((order) =>
      areOrderItemsMatching(order.items, items)
    ) ?? null
  );
}

async function reusePendingOrder({
  ordersCollection,
  orderId,
  userId,
  deliveryInfo,
  cartFingerprint,
  now,
}) {
  return ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      userId,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: PAYMENT_STATUS.UNPAID,
    },
    {
      $set: {
        deliveryInfo,
        cartFingerprint,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );
}

export async function createOrder({ userId: userIdInput, body = {} } = {}) {
  const userId = resolveUserId(userIdInput);
  const deliveryInfo = validateDeliveryInfo(getDeliveryInfoInput(body));

  const cart = await getCartsCollection().findOne({ userId });
  const cartItems = Array.isArray(cart?.items) ? cart.items : [];

  if (cartItems.length === 0) {
    throw createHttpError(400, "Cart is empty");
  }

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

  const items = cartItems.map((cartItem) => {
    const quantity = Number(cartItem?.quantity);

    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw createHttpError(400, "Invalid quantity in cart");
    }

    const product =
      cartItem?.productId instanceof ObjectId
        ? productsById.get(String(cartItem.productId))
        : null;

    if (!product) {
      throw createHttpError(404, "Product no longer exists");
    }

    if (product.availability !== true) {
      throw createHttpError(400, "Product is no longer available");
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

    const price = getEffectivePrice(product);

    return {
      productId: product._id,
      name: product.name,
      storeName:
        typeof product.storeName === "string" && product.storeName.trim()
          ? product.storeName
          : null,
      price,
      quantity,
      subtotal: roundCurrency(price * quantity),
    };
  });

  const totalAmount = roundCurrency(
    items.reduce((sum, item) => sum + item.subtotal, 0)
  );
  const cartFingerprint = buildCartFingerprint(items);
  const ordersCollection = getOrdersCollection();

  return withOrderMutationLock(String(userId), async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reusableOrder = await findReusablePendingOrder(
        ordersCollection,
        userId,
        items
      );

      if (reusableOrder) {
        try {
          const updatedOrder = await reusePendingOrder({
            ordersCollection,
            orderId: reusableOrder._id,
            userId,
            deliveryInfo,
            cartFingerprint,
            now: new Date(),
          });

          if (updatedOrder) {
            return toOrderResponse(updatedOrder);
          }
        } catch (error) {
          if (error?.code !== 11000) {
            throw error;
          }
        }

        continue;
      }

      const now = new Date();
      const order = {
        userId,
        deliveryInfo,
        items,
        totalAmount,
        orderStatus: ORDER_STATUS.PENDING,
        paymentStatus: PAYMENT_STATUS.UNPAID,
        cartFingerprint,
        createdAt: now,
        updatedAt: now,
      };

      try {
        const result = await ordersCollection.insertOne(order);
        return toOrderResponse({ ...order, _id: result.insertedId });
      } catch (error) {
        if (error?.code === 11000) {
          continue;
        }

        const dbError = new Error("Failed to create order", { cause: error });
        dbError.statusCode = 500;
        throw dbError;
      }
    }

    throw createHttpError(
      409,
      "Checkout is already in progress for this cart; please retry"
    );
  });
}

function hasStoreName(item) {
  return typeof item?.storeName === "string" && item.storeName.trim() !== "";
}

function toLookupObjectId(productId) {
  if (productId instanceof ObjectId) {
    return productId;
  }

  if (typeof productId === "string" && ObjectId.isValid(productId)) {
    return new ObjectId(productId);
  }

  return null;
}

async function getProductStoreNamesByProductId(items) {
  const productIds = items
    .filter((item) => !hasStoreName(item))
    .map((item) => toLookupObjectId(item?.productId))
    .filter(Boolean);

  if (productIds.length === 0) {
    return new Map();
  }

  const products = await getProductsCollection()
    .find(
      { _id: { $in: productIds } },
      { projection: { storeName: 1 } }
    )
    .toArray();

  return new Map(
    products
      .filter(
        (product) =>
          typeof product.storeName === "string" &&
          product.storeName.trim() !== ""
      )
      .map((product) => [String(product._id), product.storeName])
  );
}

export async function getCustomerOrders({ userId: userIdInput } = {}) {
  const userId = resolveUserId(userIdInput);

  const orders = await getOrdersCollection()
    .find(
      { userId },
      {
        projection: {
          _id: 1,
          createdAt: 1,
          paidAt: 1,
          totalAmount: 1,
          paymentStatus: 1,
          orderStatus: 1,
          deliveryInfo: 1,
          items: 1,
        },
      }
    )
    .sort({ createdAt: -1 })
    .toArray();

  const allItems = orders.flatMap((order) =>
    Array.isArray(order.items) ? order.items : []
  );
  const storeNameByProductId = await getProductStoreNamesByProductId(allItems);

  return orders.map((order) => ({
    _id: order._id,
    createdAt: order.createdAt,
    paidAt: order.paidAt ?? null,
    totalAmount: order.totalAmount,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    deliveryInfo:
      order.deliveryInfo && typeof order.deliveryInfo === "object"
        ? {
            customerName: order.deliveryInfo.customerName ?? null,
            contactNumber: order.deliveryInfo.contactNumber ?? null,
            address: order.deliveryInfo.address ?? null,
          }
        : null,
    items: (Array.isArray(order.items) ? order.items : []).map((item) => ({
      name: item?.name ?? null,
      price: typeof item?.price === "number" ? item.price : null,
      quantity: item?.quantity ?? null,
      subtotal: typeof item?.subtotal === "number" ? item.subtotal : null,
      storeName: hasStoreName(item)
        ? item.storeName
        : storeNameByProductId.get(String(item?.productId)) ?? null,
    })),
  }));
}

export async function cancelCustomerOrder({
  userId: userIdInput,
  orderId: orderIdInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const orderId = resolveOrderId(orderIdInput);
  const ordersCollection = getOrdersCollection();

  const order = await ordersCollection.findOne({ _id: orderId, userId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (
    order.orderStatus !== ORDER_STATUS.PENDING ||
    order.paymentStatus !== PAYMENT_STATUS.UNPAID
  ) {
    throw createHttpError(
      409,
      "Only pending unpaid orders can be cancelled"
    );
  }

  const now = new Date();
  const updatedOrder = await ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      userId,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: PAYMENT_STATUS.UNPAID,
    },
    {
      $set: {
        orderStatus: ORDER_STATUS.CANCELLED,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!updatedOrder) {
    throw createHttpError(
      409,
      "Order state changed and can no longer be cancelled"
    );
  }

  return {
    _id: updatedOrder._id,
    orderStatus: updatedOrder.orderStatus,
    paymentStatus: updatedOrder.paymentStatus,
    totalAmount: updatedOrder.totalAmount,
    createdAt: updatedOrder.createdAt,
    updatedAt: updatedOrder.updatedAt,
  };
}

export async function getCustomerOrderStatus({
  userId: userIdInput,
  orderId: orderIdInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const orderId = resolveOrderId(orderIdInput);

  const order = await getOrdersCollection().findOne(
    { _id: orderId, userId },
    {
      projection: {
        _id: 1,
        paymentStatus: 1,
        orderStatus: 1,
        totalAmount: 1,
        paidAt: 1,
        createdAt: 1,
      },
    }
  );

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  return {
    _id: order._id,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    totalAmount: order.totalAmount,
    paidAt: order.paidAt ?? null,
    createdAt: order.createdAt,
  };
}
