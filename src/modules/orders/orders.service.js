import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";

import { getCartsCollection } from "../carts/carts.model.js";
import { resolveUserId } from "../carts/carts.service.js";
import { getProductsCollection } from "../products/products.model.js";
import {
  expireOrderPaymentsAfterCancellation,
  prepareOrderPaymentsForCancellation,
} from "../payments/payments.service.js";
import { resolveManagerActiveStore } from "../products/products.service.js";
import { getStoresCollection } from "../stores/stores.model.js";
import {
  validatePaginationLimit,
  validatePaginationPage,
} from "../products/products.validation.js";
import {
  ORDER_STATUS,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} from "./orders.constant.js";
import { getOrdersCollection } from "./orders.model.js";
import {
  insertOrderWithStockReservation,
  restoreReservedStockForOrder,
} from "./orders.stock.js";
import {
  validateDeliveryInfo,
  validateOrderStatusTarget,
  validateOrderStatusTransition,
  validatePaymentMethod,
} from "./orders.validation.js";

const UNRESOLVED_STORE_KEY = "__unresolved__";
const ORDER_STATUS_PROGRESS = {
  [ORDER_STATUS.PENDING]: 0,
  [ORDER_STATUS.CONFIRMED]: 1,
  [ORDER_STATUS.PROCESSING]: 2,
  [ORDER_STATUS.READY_FOR_PICKUP]: 3,
  [ORDER_STATUS.OUT_FOR_DELIVERY]: 4,
  [ORDER_STATUS.DELIVERED]: 5,
  [ORDER_STATUS.CANCELLED]: -1,
};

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

function resolveProductStoreId(storeIdInput) {
  if (storeIdInput instanceof ObjectId) {
    return storeIdInput;
  }

  if (
    typeof storeIdInput === "string" &&
    ObjectId.isValid(storeIdInput.trim())
  ) {
    return new ObjectId(storeIdInput.trim());
  }

  throw createHttpError(409, "Product store ownership is missing or invalid");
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

function normalizeObjectId(value) {
  if (value instanceof ObjectId) {
    return value;
  }

  if (typeof value === "string" && ObjectId.isValid(value.trim())) {
    return new ObjectId(value.trim());
  }

  return null;
}

function getDeliveryInfoInput(body) {
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};

  return Object.prototype.hasOwnProperty.call(safeBody, "deliveryInfo")
    ? safeBody.deliveryInfo
    : safeBody;
}

function getPaymentMethodInput(body) {
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};

  return safeBody.paymentMethod;
}

function buildPaymentMethodMatchFilter(paymentMethod) {
  if (paymentMethod === PAYMENT_METHOD.STRIPE) {
    return {
      $or: [
        { paymentMethod: PAYMENT_METHOD.STRIPE },
        { paymentMethod: { $exists: false } },
        { paymentMethod: null },
      ],
    };
  }

  return { paymentMethod };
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
  const {
    cartFingerprint: _cartFingerprint,
    stockReservedAt: _stockReservedAt,
    stockRestoredAt: _stockRestoredAt,
    stockRestoredStores: _stockRestoredStores,
    stockRestoreClaimedAt: _stockRestoreClaimedAt,
    ...response
  } = order;
  return response;
}

function validateProductStock(product, quantity) {
  if (product.availability !== true) {
    throw createHttpError(400, "Product is no longer available");
  }

  const stockQuantity = Number(product.stockQuantity);

  if (!Number.isFinite(stockQuantity) || stockQuantity <= 0) {
    throw createHttpError(400, "Product is out of stock");
  }

  if (quantity > stockQuantity) {
    throw createHttpError(400, "Insufficient stock for the requested quantity");
  }
}

function buildNoCancelledStoreStatusesFilter() {
  return {
    $expr: {
      $not: [
        {
          $in: [
            ORDER_STATUS.CANCELLED,
            {
              $map: {
                input: {
                  $objectToArray: {
                    $ifNull: ["$storeStatuses", { $literal: {} }],
                  },
                },
                as: "storeStatus",
                in: "$$storeStatus.v",
              },
            },
          ],
        },
      ],
    },
  };
}

async function findReusablePendingOrder(
  ordersCollection,
  userId,
  items,
  paymentMethod
) {
  const pendingOrders = await ordersCollection
    .find(
      {
        userId,
        orderStatus: ORDER_STATUS.PENDING,
        paymentStatus: PAYMENT_STATUS.UNPAID,
        ...buildPaymentMethodMatchFilter(paymentMethod),
        ...buildNoCancelledStoreStatusesFilter(),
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
  paymentMethod,
  now,
}) {
  return ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      userId,
      orderStatus: ORDER_STATUS.PENDING,
      paymentStatus: PAYMENT_STATUS.UNPAID,
      ...buildPaymentMethodMatchFilter(paymentMethod),
      ...buildNoCancelledStoreStatusesFilter(),
    },
    {
      $set: {
        deliveryInfo,
        cartFingerprint,
        paymentMethod,
        updatedAt: now,
      },
    },
    { returnDocument: "after" }
  );
}

function buildPurchasedCartItemFilters(orderItems) {
  if (!Array.isArray(orderItems)) {
    return [];
  }

  const filters = [];
  const seen = new Set();

  for (const item of orderItems) {
    if (!item || item.productId === undefined || item.productId === null) {
      continue;
    }

    const quantity = Number(item.quantity);

    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      continue;
    }

    const key = `${String(item.productId)}:${quantity}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    filters.push({ productId: item.productId, quantity });
  }

  return filters;
}

async function clearPurchasedCartItems({ userId, orderItems, now }) {
  const purchasedFilters = buildPurchasedCartItemFilters(orderItems);

  if (purchasedFilters.length === 0) {
    return;
  }

  await getCartsCollection().updateOne(
    { userId },
    {
      $pull: {
        items: { $or: purchasedFilters },
      },
      $set: { updatedAt: now },
    }
  );
}

function cartContainsPurchasedItems(cart, orderItems) {
  const cartItems = Array.isArray(cart?.items) ? cart.items : [];

  return buildPurchasedCartItemFilters(orderItems).every((purchasedItem) =>
    cartItems.some(
      (cartItem) =>
        cartItem?.productId instanceof ObjectId &&
        cartItem.productId.equals(purchasedItem.productId) &&
        Number(cartItem.quantity) === purchasedItem.quantity
    )
  );
}

export async function createOrder({ userId: userIdInput, body = {} } = {}) {
  const userId = resolveUserId(userIdInput);
  const deliveryInfo = validateDeliveryInfo(getDeliveryInfoInput(body));
  const paymentMethod = validatePaymentMethod(getPaymentMethodInput(body));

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

  const isStripeOrder = paymentMethod === PAYMENT_METHOD.STRIPE;
  const stockValidationTargets = [];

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

    if (isStripeOrder) {
      stockValidationTargets.push({ product, quantity });
    } else {
      validateProductStock(product, quantity);
    }

    const storeId = resolveProductStoreId(product.storeId);
    const price = getEffectivePrice(product);

    return {
      productId: product._id,
      name: product.name,
      storeId,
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
    if (paymentMethod === PAYMENT_METHOD.CASH_ON_DELIVERY) {
      const currentCart = await getCartsCollection().findOne({ userId });

      if (!cartContainsPurchasedItems(currentCart, items)) {
        throw createHttpError(
          409,
          "Cart changed during checkout; please retry"
        );
      }

      const now = new Date();
      const order = {
        userId,
        deliveryInfo,
        items,
        totalAmount,
        orderStatus: ORDER_STATUS.CONFIRMED,
        paymentStatus: PAYMENT_STATUS.UNPAID,
        paymentMethod,
        cartFingerprint,
        stockReservedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      const createdOrder = await insertOrderWithStockReservation({
        ordersCollection,
        order,
        now,
      });

      try {
        const clearNow = new Date();
        await clearPurchasedCartItems({
          userId,
          orderItems: order.items,
          now: clearNow,
        });
        await ordersCollection.updateOne(
          { _id: createdOrder._id, cartClearedAt: { $exists: false } },
          { $set: { cartClearedAt: clearNow } }
        );
      } catch {
        // Order creation is authoritative; leave cartClearedAt unset so a retry can clean up.
      }

      return toOrderResponse(createdOrder);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reusableOrder = await findReusablePendingOrder(
        ordersCollection,
        userId,
        items,
        paymentMethod
      );

      if (reusableOrder) {
        try {
          const updatedOrder = await reusePendingOrder({
            ordersCollection,
            orderId: reusableOrder._id,
            userId,
            deliveryInfo,
            cartFingerprint,
            paymentMethod,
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

      for (const target of stockValidationTargets) {
        validateProductStock(target.product, target.quantity);
      }

      const now = new Date();
      const order = {
        userId,
        deliveryInfo,
        items,
        totalAmount,
        orderStatus: ORDER_STATUS.PENDING,
        paymentStatus: PAYMENT_STATUS.UNPAID,
        paymentMethod,
        cartFingerprint,
        stockReservedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      try {
        const createdOrder = await insertOrderWithStockReservation({
          ordersCollection,
          order,
          now,
        });
        return toOrderResponse(createdOrder);
      } catch (error) {
        if (error?.code === 11000) {
          continue;
        }

        if (error?.statusCode) {
          throw error;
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

function getStoreStatusMap(order) {
  const storeStatuses = order?.storeStatuses;

  return storeStatuses &&
    typeof storeStatuses === "object" &&
    !Array.isArray(storeStatuses)
    ? storeStatuses
    : {};
}

function deriveCustomerStoreStatus(orderStatus, storeStatusMap, storeIdString) {
  if (orderStatus === ORDER_STATUS.CANCELLED) {
    return ORDER_STATUS.CANCELLED;
  }

  if (storeIdString) {
    const storeStatus = storeStatusMap[storeIdString];
    if (typeof storeStatus === "string" && storeStatus) {
      return storeStatus;
    }
  } else {
    const unresolvedStatus = storeStatusMap[UNRESOLVED_STORE_KEY];
    if (typeof unresolvedStatus === "string" && unresolvedStatus) {
      return unresolvedStatus;
    }
  }

  return typeof orderStatus === "string" ? orderStatus : null;
}

async function getProductStoreInfoByProductId(items) {
  const productIds = new Map();

  for (const item of items) {
    if (hasStoreName(item) && normalizeObjectId(item?.storeId)) {
      continue;
    }

    const productId = toLookupObjectId(item?.productId);
    if (productId) {
      productIds.set(String(productId), productId);
    }
  }

  if (productIds.size === 0) {
    return new Map();
  }

  const products = await getProductsCollection()
    .find(
      { _id: { $in: [...productIds.values()] } },
      { projection: { _id: 1, storeId: 1, storeName: 1 } }
    )
    .toArray();

  return new Map(
    products.map((product) => [
      String(product._id),
      {
        storeId: normalizeObjectId(product.storeId),
        storeName:
          typeof product.storeName === "string" &&
          product.storeName.trim() !== ""
            ? product.storeName
            : null,
      },
    ])
  );
}

async function getStoreNamesByIds(storeIdStrings) {
  const storeObjectIds = new Map();

  for (const storeId of storeIdStrings) {
    if (ObjectId.isValid(storeId)) {
      storeObjectIds.set(storeId, new ObjectId(storeId));
    }
  }

  if (storeObjectIds.size === 0) {
    return new Map();
  }

  const stores = await getStoresCollection()
    .find(
      { _id: { $in: [...storeObjectIds.values()] } },
      { projection: { _id: 1, name: 1 } }
    )
    .toArray();

  return new Map(
    stores
      .filter(
        (store) =>
          typeof store.name === "string" && store.name.trim() !== ""
      )
      .map((store) => [String(store._id), store.name])
  );
}

function buildCustomerOrderStoreDetails({
  order,
  productStoreInfoByProductId,
  storeNamesById,
}) {
  const storeStatusMap = getStoreStatusMap(order);
  const rawItems = Array.isArray(order.items) ? order.items : [];
  const entryByKey = new Map();
  const storeStatuses = [];

  const items = rawItems.map((item) => {
    const productStoreInfo = productStoreInfoByProductId.get(
      String(item?.productId)
    );
    const storeId =
      normalizeObjectId(item?.storeId) ?? productStoreInfo?.storeId ?? null;
    const storeIdString = storeId ? String(storeId) : null;
    const storeName =
      (hasStoreName(item) ? item.storeName : productStoreInfo?.storeName) ??
      (storeIdString ? storeNamesById.get(storeIdString) : null) ??
      null;
    const storeStatus = deriveCustomerStoreStatus(
      order.orderStatus,
      storeStatusMap,
      storeIdString
    );
    const entryKey = storeIdString
      ? `store:${storeIdString}`
      : `unresolved:${storeName ?? ""}`;
    const existingEntry = entryByKey.get(entryKey);

    if (existingEntry) {
      if (!existingEntry.storeName && storeName) {
        existingEntry.storeName = storeName;
      }
    } else {
      const entry = {
        storeId: storeIdString,
        storeName,
        status: storeStatus,
      };
      entryByKey.set(entryKey, entry);
      storeStatuses.push(entry);
    }

    return {
      name: item?.name ?? null,
      price: typeof item?.price === "number" ? item.price : null,
      quantity: item?.quantity ?? null,
      subtotal: typeof item?.subtotal === "number" ? item.subtotal : null,
      storeId: storeIdString,
      storeName,
      storeStatus,
    };
  });

  for (const [storeKey, rawStatus] of Object.entries(storeStatusMap)) {
    if (typeof rawStatus !== "string" || !rawStatus) {
      continue;
    }

    if (storeKey === UNRESOLVED_STORE_KEY) {
      if (!storeStatuses.some((entry) => entry.storeId === null)) {
        storeStatuses.push({
          storeId: null,
          storeName: null,
          status: deriveCustomerStoreStatus(
            order.orderStatus,
            storeStatusMap,
            null
          ),
        });
      }
      continue;
    }

    const entryKey = `store:${storeKey}`;
    if (entryByKey.has(entryKey)) {
      continue;
    }

    const entry = {
      storeId: storeKey,
      storeName: storeNamesById.get(storeKey) ?? null,
      status: deriveCustomerStoreStatus(
        order.orderStatus,
        storeStatusMap,
        storeKey
      ),
    };
    entryByKey.set(entryKey, entry);
    storeStatuses.push(entry);
  }

  return { items, storeStatuses };
}

async function buildCustomerOrderDetailsForOrders(orders) {
  const allItems = orders.flatMap((order) =>
    Array.isArray(order.items) ? order.items : []
  );
  const productStoreInfoByProductId =
    await getProductStoreInfoByProductId(allItems);
  const candidateStoreIds = new Set();

  for (const order of orders) {
    for (const storeKey of Object.keys(getStoreStatusMap(order))) {
      if (storeKey !== UNRESOLVED_STORE_KEY) {
        candidateStoreIds.add(storeKey);
      }
    }

    for (const item of Array.isArray(order.items) ? order.items : []) {
      const productStoreInfo = productStoreInfoByProductId.get(
        String(item?.productId)
      );
      const storeId =
        normalizeObjectId(item?.storeId) ?? productStoreInfo?.storeId ?? null;
      if (storeId) {
        candidateStoreIds.add(String(storeId));
      }
    }
  }

  const storeNamesById = await getStoreNamesByIds(candidateStoreIds);

  return orders.map((order) =>
    buildCustomerOrderStoreDetails({
      order,
      productStoreInfoByProductId,
      storeNamesById,
    })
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
          stripeSessionId: 1,
          totalAmount: 1,
          paymentMethod: 1,
          paymentStatus: 1,
          orderStatus: 1,
          deliveryInfo: 1,
          items: 1,
          storeStatuses: 1,
        },
      }
    )
    .sort({ createdAt: -1 })
    .toArray();

  const orderDetails = await buildCustomerOrderDetailsForOrders(orders);

  return orders.map((order, index) => {
    const { items, storeStatuses } = orderDetails[index];

    return {
      _id: order._id,
      createdAt: order.createdAt,
      paidAt: order.paidAt ?? null,
      stripeSessionId:
        typeof order.stripeSessionId === "string" &&
        order.stripeSessionId.trim()
          ? order.stripeSessionId.trim()
          : null,
      totalAmount: order.totalAmount,
      paymentMethod: order.paymentMethod ?? null,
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
      items,
      storeStatuses,
    };
  });
}

function getOrderItemSubtotal(item) {
  if (typeof item?.subtotal === "number" && Number.isFinite(item.subtotal)) {
    return item.subtotal;
  }

  const price = Number(item?.price);
  const quantity = Number(item?.quantity);

  if (Number.isFinite(price) && Number.isFinite(quantity)) {
    return price * quantity;
  }

  return 0;
}

function buildStoreOrderItem(item, product, store) {
  const subtotal = getOrderItemSubtotal(item);

  return {
    productId: item?.productId != null ? String(item.productId) : null,
    name:
      typeof item?.name === "string"
        ? item.name
        : typeof product?.name === "string"
          ? product.name
          : null,
    price:
      typeof item?.price === "number" && Number.isFinite(item.price)
        ? item.price
        : null,
    quantity: item?.quantity ?? null,
    subtotal: roundCurrency(subtotal),
    storeName: hasStoreName(item)
      ? item.storeName
      : typeof product?.storeName === "string" && product.storeName.trim() !== ""
        ? product.storeName
        : store.name ?? null,
  };
}

export async function getStoreOrders({ managerId, page, limit } = {}) {
  const currentPage = validatePaginationPage(page);
  const pageLimit = validatePaginationLimit(limit);
  const store = await resolveManagerActiveStore(managerId);
  const storeIdString = String(store._id);

  const storeProducts = await getProductsCollection()
    .find(
      { $or: [{ storeId: store._id }, { storeId: storeIdString }] },
      { projection: { _id: 1, name: 1, storeId: 1, storeName: 1 } }
    )
    .toArray();
  const storeProductsById = new Map(
    storeProducts.map((product) => [String(product._id), product])
  );

  const productIdCandidates = storeProducts.flatMap((product) => [
    product._id,
    String(product._id),
  ]);
  const itemMatchConditions = [
    { "items.storeId": { $in: [store._id, storeIdString] } },
  ];

  if (productIdCandidates.length > 0) {
    itemMatchConditions.push({
      "items.productId": { $in: productIdCandidates },
    });
  }

  const orders = await getOrdersCollection()
    .find(
      { $or: itemMatchConditions },
      {
        projection: {
          _id: 1,
          createdAt: 1,
          paidAt: 1,
          deliveryInfo: 1,
          items: 1,
          paymentMethod: 1,
          paymentStatus: 1,
          orderStatus: 1,
          storeStatuses: 1,
          statusVersion: 1,
        },
      }
    )
    .sort({ createdAt: -1 })
    .toArray();

  const storeOrders = [];

  for (const order of orders) {
    const rawItems = Array.isArray(order.items) ? order.items : [];
    const items = [];
    let storeSubtotal = 0;

    for (const item of rawItems) {
      const snapshotStoreId = normalizeObjectId(item?.storeId);
      let product = null;

      if (snapshotStoreId) {
        if (!snapshotStoreId.equals(store._id)) {
          continue;
        }

        const productId = normalizeObjectId(item?.productId);
        product = productId
          ? storeProductsById.get(String(productId)) ?? null
          : null;
      } else {
        const productId = normalizeObjectId(item?.productId);
        product = productId
          ? storeProductsById.get(String(productId)) ?? null
          : null;

        if (!product) {
          continue;
        }
      }

      storeSubtotal += getOrderItemSubtotal(item);
      items.push(buildStoreOrderItem(item, product, store));
    }

    if (items.length === 0) {
      continue;
    }

    const storeStatuses =
      order.storeStatuses &&
      typeof order.storeStatuses === "object" &&
      !Array.isArray(order.storeStatuses)
        ? order.storeStatuses
        : null;
    const storeOrderStatus =
      order.orderStatus === ORDER_STATUS.CANCELLED
        ? ORDER_STATUS.CANCELLED
        : storeStatuses && typeof storeStatuses[storeIdString] === "string"
          ? storeStatuses[storeIdString]
          : order.orderStatus ?? null;

    const customerName =
      typeof order.deliveryInfo?.customerName === "string" &&
      order.deliveryInfo.customerName.trim()
        ? order.deliveryInfo.customerName.trim()
        : null;
    const contactNumber =
      typeof order.deliveryInfo?.contactNumber === "string" &&
      order.deliveryInfo.contactNumber.trim()
        ? order.deliveryInfo.contactNumber.trim()
        : null;
    const address =
      typeof order.deliveryInfo?.address === "string" &&
      order.deliveryInfo.address.trim()
        ? order.deliveryInfo.address.trim()
        : null;

    storeOrders.push({
      _id: order._id,
      customerName,
      deliveryInfo: {
        customerName,
        contactNumber,
        address,
      },
      createdAt: order.createdAt ?? null,
      paidAt: order.paidAt ?? null,
      items,
      storeSubtotal: roundCurrency(storeSubtotal),
      paymentMethod: order.paymentMethod ?? null,
      paymentStatus: order.paymentStatus ?? null,
      orderStatus: storeOrderStatus,
      statusVersion:
        typeof order.statusVersion === "number" ? order.statusVersion : 0,
    });
  }

  const total = storeOrders.length;
  const totalPages = Math.ceil(total / pageLimit);
  const skip = (currentPage - 1) * pageLimit;

  return {
    orders: storeOrders.slice(skip, skip + pageLimit),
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

function getStatusInput(body) {
  const safeBody =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};

  return safeBody.orderStatus ?? safeBody.status;
}

async function resolveOrderItemStoreIds(items) {
  const itemList = Array.isArray(items) ? items : [];
  const productIdsByString = new Map();

  for (const item of itemList) {
    if (normalizeObjectId(item?.storeId)) {
      continue;
    }

    const productId = normalizeObjectId(item?.productId);
    if (productId) {
      productIdsByString.set(String(productId), productId);
    }
  }

  const productStoreById = new Map();

  if (productIdsByString.size > 0) {
    const products = await getProductsCollection()
      .find(
        { _id: { $in: [...productIdsByString.values()] } },
        { projection: { _id: 1, storeId: 1 } }
      )
      .toArray();

    for (const product of products) {
      productStoreById.set(
        String(product._id),
        normalizeObjectId(product.storeId)
      );
    }
  }

  return itemList.map((item) => {
    const snapshotStoreId = normalizeObjectId(item?.storeId);

    if (snapshotStoreId) {
      return snapshotStoreId;
    }

    const productId = normalizeObjectId(item?.productId);
    if (!productId) {
      return null;
    }

    return productStoreById.get(String(productId)) ?? null;
  });
}

function deriveOverallOrderStatus(storeStatuses) {
  const activeStatuses = Object.values(storeStatuses).filter(
    (status) =>
      typeof status === "string" && status !== ORDER_STATUS.CANCELLED
  );

  if (activeStatuses.length === 0) {
    return ORDER_STATUS.CANCELLED;
  }

  if (activeStatuses.every((status) => status === ORDER_STATUS.DELIVERED)) {
    return ORDER_STATUS.DELIVERED;
  }

  let leastAdvanced = activeStatuses[0];

  for (const status of activeStatuses.slice(1)) {
    const progress = ORDER_STATUS_PROGRESS[status] ?? 0;
    const leastProgress = ORDER_STATUS_PROGRESS[leastAdvanced] ?? 0;

    if (progress < leastProgress) {
      leastAdvanced = status;
    }
  }

  return leastAdvanced;
}

export async function updateStoreOrderStatus({
  managerId,
  orderId: orderIdInput,
  body = {},
} = {}) {
  const orderId = resolveOrderId(orderIdInput);
  const targetStatus = validateOrderStatusTarget(getStatusInput(body));
  const store = await resolveManagerActiveStore(managerId);
  const ordersCollection = getOrdersCollection();
  const order = await ordersCollection.findOne({ _id: orderId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  if (order.orderStatus === ORDER_STATUS.CANCELLED) {
    if (order.stockReservedAt && order.stockRestoredAt == null) {
      await restoreReservedStockForOrder({ orderId: order._id });
    }

    throw createHttpError(409, "Cancelled orders cannot be updated");
  }

  const storeIdString = String(store._id);
  const itemStoreIds = await resolveOrderItemStoreIds(order.items);
  const ownsStoreItem = itemStoreIds.some(
    (itemStoreId) => itemStoreId && itemStoreId.equals(store._id)
  );

  if (!ownsStoreItem) {
    throw createHttpError(
      403,
      "You do not have permission to update this order"
    );
  }

  if (targetStatus === ORDER_STATUS.CANCELLED) {
    if (order.paymentMethod === PAYMENT_METHOD.CASH_ON_DELIVERY) {
      if (order.paymentStatus !== PAYMENT_STATUS.UNPAID) {
        throw createHttpError(
          409,
          "Paid cash on delivery orders cannot be cancelled by store managers"
        );
      }
    } else if (order.paymentStatus !== PAYMENT_STATUS.PAID) {
      throw createHttpError(
        409,
        "Unpaid orders cannot be cancelled by store managers"
      );
    }
  }

  const existingStoreStatuses =
    order.storeStatuses &&
    typeof order.storeStatuses === "object" &&
    !Array.isArray(order.storeStatuses)
      ? order.storeStatuses
      : {};
  const currentStoreStatus =
    typeof existingStoreStatuses[storeIdString] === "string"
      ? existingStoreStatuses[storeIdString]
      : order.orderStatus;

  if (
    targetStatus === ORDER_STATUS.CANCELLED &&
    (order.orderStatus === ORDER_STATUS.DELIVERED ||
      currentStoreStatus === ORDER_STATUS.DELIVERED)
  ) {
    throw createHttpError(409, "Delivered orders cannot be cancelled");
  }

  if (
    targetStatus === ORDER_STATUS.CANCELLED &&
    currentStoreStatus === ORDER_STATUS.CANCELLED &&
    order.stockReservedAt &&
    order.stockRestoredAt == null
  ) {
    await restoreReservedStockForOrder({
      orderId: order._id,
      storeId: storeIdString,
    });
  }

  validateOrderStatusTransition(currentStoreStatus, targetStatus);

  const nextStoreStatuses = { ...existingStoreStatuses };
  let hasUnresolvedStore = false;

  for (const itemStoreId of itemStoreIds) {
    if (itemStoreId) {
      const key = String(itemStoreId);
      if (typeof nextStoreStatuses[key] !== "string") {
        nextStoreStatuses[key] = order.orderStatus;
      }
    } else {
      hasUnresolvedStore = true;
    }
  }

  if (typeof nextStoreStatuses[storeIdString] !== "string") {
    nextStoreStatuses[storeIdString] = order.orderStatus;
  }

  if (
    hasUnresolvedStore &&
    typeof nextStoreStatuses[UNRESOLVED_STORE_KEY] !== "string"
  ) {
    nextStoreStatuses[UNRESOLVED_STORE_KEY] = order.orderStatus;
  }

  nextStoreStatuses[storeIdString] = targetStatus;

  const overallOrderStatus = deriveOverallOrderStatus(nextStoreStatuses);
  const now = new Date();
  const versionFilter =
    order.statusVersion === undefined
      ? { statusVersion: { $exists: false } }
      : { statusVersion: order.statusVersion };
  const paymentStatusFilter =
    typeof order.paymentStatus === "string"
      ? { paymentStatus: order.paymentStatus }
      : {};

  const updatedOrder = await ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      orderStatus: order.orderStatus,
      ...paymentStatusFilter,
      ...versionFilter,
    },
    {
      $set: {
        storeStatuses: nextStoreStatuses,
        orderStatus: overallOrderStatus,
        updatedAt: now,
      },
      $inc: { statusVersion: 1 },
    },
    { returnDocument: "after" }
  );

  if (!updatedOrder) {
    throw createHttpError(
      409,
      "Order status changed concurrently; please retry"
    );
  }

  if (updatedOrder.orderStatus === ORDER_STATUS.CANCELLED) {
    await restoreReservedStockForOrder({ orderId: updatedOrder._id });
  } else if (targetStatus === ORDER_STATUS.CANCELLED) {
    await restoreReservedStockForOrder({
      orderId: updatedOrder._id,
      storeId: storeIdString,
    });
  }

  return {
    _id: updatedOrder._id,
    storeId: store._id,
    orderStatus: targetStatus,
    overallOrderStatus: updatedOrder.orderStatus,
    paymentStatus: updatedOrder.paymentStatus,
    updatedAt: updatedOrder.updatedAt,
    statusVersion:
      typeof updatedOrder.statusVersion === "number"
        ? updatedOrder.statusVersion
        : 1,
  };
}

export async function cancelCustomerOrder({
  userId: userIdInput,
  orderId: orderIdInput,
  stripe: stripeInput,
} = {}) {
  const userId = resolveUserId(userIdInput);
  const orderId = resolveOrderId(orderIdInput);
  const ordersCollection = getOrdersCollection();

  const order = await ordersCollection.findOne({ _id: orderId, userId });

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  const isCashOnDelivery =
    order.paymentMethod === PAYMENT_METHOD.CASH_ON_DELIVERY;
  const isUnpaid = order.paymentStatus === PAYMENT_STATUS.UNPAID;
  const canCancelStripeOrder =
    order.orderStatus === ORDER_STATUS.PENDING && isUnpaid;
  const canCancelCashOnDeliveryOrder =
    isCashOnDelivery &&
    order.orderStatus === ORDER_STATUS.CONFIRMED &&
    isUnpaid;

  if (!canCancelStripeOrder && !canCancelCashOnDeliveryOrder) {
    if (order.stockReservedAt && order.stockRestoredAt == null) {
      await restoreReservedStockForOrder({ orderId: order._id });
    }

    throw createHttpError(
      409,
      "Only unpaid orders that have not started processing can be cancelled"
    );
  }

  await prepareOrderPaymentsForCancellation({
    orderId,
    order,
    stripe: stripeInput,
  });

  const normalizedStripeSessionId =
    typeof order.stripeSessionId === "string" && order.stripeSessionId.trim()
      ? order.stripeSessionId.trim()
      : null;
  const stripeSessionFilter = normalizedStripeSessionId
    ? { stripeSessionId: normalizedStripeSessionId }
    : {
        $or: [
          { stripeSessionId: { $exists: false } },
          { stripeSessionId: null },
        ],
      };

  const now = new Date();
  const existingStoreStatuses =
    order.storeStatuses &&
    typeof order.storeStatuses === "object" &&
    !Array.isArray(order.storeStatuses)
      ? order.storeStatuses
      : null;
  const cancelledStoreStatuses = existingStoreStatuses
    ? Object.fromEntries(
        Object.keys(existingStoreStatuses).map((storeId) => [
          storeId,
          ORDER_STATUS.CANCELLED,
        ])
      )
    : null;
  const cancellableOrderStatuses = isCashOnDelivery
    ? [ORDER_STATUS.PENDING, ORDER_STATUS.CONFIRMED]
    : [ORDER_STATUS.PENDING];
  const paymentMethodFilter = isCashOnDelivery
    ? { paymentMethod: PAYMENT_METHOD.CASH_ON_DELIVERY }
    : {};
  const updatedOrder = await ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      userId,
      orderStatus: { $in: cancellableOrderStatuses },
      paymentStatus: PAYMENT_STATUS.UNPAID,
      ...paymentMethodFilter,
      ...stripeSessionFilter,
    },
    {
      $set: {
        orderStatus: ORDER_STATUS.CANCELLED,
        ...(cancelledStoreStatuses
          ? { storeStatuses: cancelledStoreStatuses }
          : {}),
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

  await expireOrderPaymentsAfterCancellation({
    orderId,
  });

  await restoreReservedStockForOrder({ orderId: updatedOrder._id });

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
        paymentMethod: 1,
        paymentStatus: 1,
        orderStatus: 1,
        totalAmount: 1,
        paidAt: 1,
        createdAt: 1,
        items: 1,
        storeStatuses: 1,
      },
    }
  );

  if (!order) {
    throw createHttpError(404, "Order not found");
  }

  const [{ storeStatuses }] = await buildCustomerOrderDetailsForOrders([order]);

  return {
    _id: order._id,
    paymentMethod: order.paymentMethod ?? null,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
    totalAmount: order.totalAmount,
    paidAt: order.paidAt ?? null,
    createdAt: order.createdAt,
    storeStatuses,
  };
}
