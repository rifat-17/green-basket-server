import { ObjectId } from "mongodb";

import { client, db } from "../../config/db.js";
import { getProductsCollection } from "../products/products.model.js";
import { getOrdersCollection } from "./orders.model.js";

const RESTORE_CLAIM_STALE_MS = 60 * 1000;

let transactionSupportPromise = null;

async function supportsTransactions() {
  if (!transactionSupportPromise) {
    transactionSupportPromise = (async () => {
      try {
        const hello = await db.admin().command({ hello: 1 });
        return Boolean(hello?.setName) || hello?.msg === "isdbgrid";
      } catch {
        return false;
      }
    })();
  }

  return transactionSupportPromise;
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

function createStockConflictError() {
  const error = new Error("Insufficient stock for the requested quantity");
  error.statusCode = 409;
  return error;
}

function notRestoredFilter() {
  return {
    $or: [
      { stockRestoredAt: { $exists: false } },
      { stockRestoredAt: null },
    ],
  };
}

export function aggregateOrderStockReservations(items) {
  const reservationsByProduct = new Map();

  for (const item of Array.isArray(items) ? items : []) {
    const productId = normalizeObjectId(item?.productId);
    const quantity = Number(item?.quantity);

    if (!productId || !Number.isSafeInteger(quantity) || quantity < 1) {
      continue;
    }

    const key = String(productId);
    const existing = reservationsByProduct.get(key);

    if (existing) {
      existing.quantity += quantity;
    } else {
      reservationsByProduct.set(key, { productId, quantity });
    }
  }

  return [...reservationsByProduct.values()];
}

function normalizeStoreId(value) {
  const storeId = normalizeObjectId(value);
  return storeId ? String(storeId) : null;
}

function getRestoredStoreIds(order) {
  if (!Array.isArray(order?.stockRestoredStores)) {
    return new Set();
  }

  return new Set(order.stockRestoredStores.map((storeId) => String(storeId)));
}

function getRestorableItems(order, storeIdString) {
  const restoredStoreIds = getRestoredStoreIds(order);
  const items = Array.isArray(order?.items) ? order.items : [];

  if (!storeIdString) {
    return items.filter((item) => {
      const itemStoreId = normalizeStoreId(item?.storeId);
      return !itemStoreId || !restoredStoreIds.has(itemStoreId);
    });
  }

  if (restoredStoreIds.has(storeIdString)) {
    return null;
  }

  return items.filter(
    (item) => normalizeStoreId(item?.storeId) === storeIdString
  );
}

async function reserveSingleProductStock(reservation, now, session) {
  const options = { returnDocument: "after" };

  if (session) {
    options.session = session;
  }

  return getProductsCollection().findOneAndUpdate(
    {
      _id: reservation.productId,
      availability: true,
      stockQuantity: { $gte: reservation.quantity },
    },
    [
      {
        $set: {
          stockQuantity: {
            $subtract: ["$stockQuantity", reservation.quantity],
          },
        },
      },
      {
        $set: {
          availability: { $gt: ["$stockQuantity", 0] },
          updatedAt: now,
        },
      },
    ],
    options
  );
}

async function addProductStock(reservation, now, session) {
  const options = { returnDocument: "after" };

  if (session) {
    options.session = session;
  }

  return getProductsCollection().findOneAndUpdate(
    { _id: reservation.productId },
    [
      {
        $set: {
          stockQuantity: {
            $add: [
              { $ifNull: ["$stockQuantity", 0] },
              reservation.quantity,
            ],
          },
        },
      },
      {
        $set: {
          availability: { $gt: ["$stockQuantity", 0] },
          updatedAt: now,
        },
      },
    ],
    options
  );
}

async function subtractProductStock(reservation, now, session) {
  const options = { returnDocument: "after" };

  if (session) {
    options.session = session;
  }

  return getProductsCollection().findOneAndUpdate(
    { _id: reservation.productId },
    [
      {
        $set: {
          stockQuantity: {
            $subtract: [
              { $ifNull: ["$stockQuantity", 0] },
              reservation.quantity,
            ],
          },
        },
      },
      {
        $set: {
          availability: { $gt: ["$stockQuantity", 0] },
          updatedAt: now,
        },
      },
    ],
    options
  );
}

async function reserveReservationsOrThrow(reservations, now, session) {
  for (const reservation of reservations) {
    const updatedProduct = await reserveSingleProductStock(
      reservation,
      now,
      session
    );

    if (!updatedProduct) {
      throw createStockConflictError();
    }
  }
}

async function releaseReservedStock(reservations, now) {
  const errors = [];

  for (const reservation of [...reservations].reverse()) {
    try {
      await addProductStock(reservation, now);
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length > 0) {
    console.error(
      "Failed to release reserved stock after order insertion failure",
      errors
    );
  }
}

export async function insertOrderWithStockReservation({
  ordersCollection = getOrdersCollection(),
  order,
  now = order?.createdAt instanceof Date ? order.createdAt : new Date(),
  useTransactions,
} = {}) {
  const reservations = aggregateOrderStockReservations(order?.items);
  const canUseTransactions =
    useTransactions === false ? false : await supportsTransactions();

  if (canUseTransactions) {
    const session = client.startSession();

    try {
      const insertedId = await session.withTransaction(async () => {
        await reserveReservationsOrThrow(reservations, now, session);
        const result = await ordersCollection.insertOne(order, { session });
        return result.insertedId;
      });

      return { ...order, _id: insertedId };
    } finally {
      await session.endSession();
    }
  }

  const reserved = [];

  try {
    for (const reservation of reservations) {
      const updatedProduct = await reserveSingleProductStock(
        reservation,
        now
      );

      if (!updatedProduct) {
        throw createStockConflictError();
      }

      reserved.push(reservation);
    }
  } catch (error) {
    await releaseReservedStock(reserved, new Date());
    throw error;
  }

  try {
    const result = await ordersCollection.insertOne(order);
    return { ...order, _id: result.insertedId };
  } catch (error) {
    await releaseReservedStock(reserved, new Date());
    throw error;
  }
}

function buildRestoreSuccessUpdate({ storeIdString, now }) {
  if (storeIdString) {
    return {
      $addToSet: { stockRestoredStores: storeIdString },
      $unset: { stockRestoreClaimedAt: "" },
    };
  }

  return {
    $set: { stockRestoredAt: new Date(now.getTime()) },
    $unset: { stockRestoreClaimedAt: "" },
  };
}

async function restoreWithTransaction(orderId, now, storeIdString) {
  const ordersCollection = getOrdersCollection();
  const session = client.startSession();

  try {
    let restored = false;

    await session.withTransaction(async () => {
      restored = false;

      const order = await ordersCollection.findOne(
        { _id: orderId },
        { session }
      );

      if (!order?.stockReservedAt || order.stockRestoredAt != null) {
        return;
      }

      const restorableItems = getRestorableItems(order, storeIdString);

      if (restorableItems === null) {
        return;
      }

      const reservations = aggregateOrderStockReservations(restorableItems);

      for (const reservation of reservations) {
        await addProductStock(reservation, now, session);
      }

      const updateFilter = {
        _id: orderId,
        ...notRestoredFilter(),
      };

      if (storeIdString) {
        updateFilter.stockRestoredStores = { $ne: storeIdString };
      }

      const updateResult = await ordersCollection.updateOne(
        updateFilter,
        buildRestoreSuccessUpdate({ storeIdString, now }),
        { session }
      );

      restored = (updateResult.matchedCount ?? updateResult.modifiedCount) > 0;
    });

    return restored;
  } finally {
    await session.endSession();
  }
}

async function restoreWithCompensation(orderId, now, storeIdString) {
  const ordersCollection = getOrdersCollection();
  const staleBefore = new Date(now.getTime() - RESTORE_CLAIM_STALE_MS);
  const claimConditions = [
    { stockReservedAt: { $exists: true, $ne: null } },
    notRestoredFilter(),
    {
      $or: [
        { stockRestoreClaimedAt: { $exists: false } },
        { stockRestoreClaimedAt: null },
        { stockRestoreClaimedAt: { $lt: staleBefore } },
      ],
    },
  ];

  if (storeIdString) {
    claimConditions.push({ stockRestoredStores: { $ne: storeIdString } });
  }

  const claimedOrder = await ordersCollection.findOneAndUpdate(
    {
      _id: orderId,
      $and: claimConditions,
    },
    { $set: { stockRestoreClaimedAt: now } },
    { returnDocument: "after" }
  );

  if (!claimedOrder) {
    return false;
  }

  const restorableItems = getRestorableItems(claimedOrder, storeIdString);

  if (restorableItems === null) {
    await ordersCollection
      .updateOne(
        { _id: orderId, stockRestoreClaimedAt: now },
        { $unset: { stockRestoreClaimedAt: "" } }
      )
      .catch(() => {});
    return false;
  }

  const reservations = aggregateOrderStockReservations(restorableItems);
  const restoredReservations = [];

  try {
    for (const reservation of reservations) {
      await addProductStock(reservation, now);
      restoredReservations.push(reservation);
    }

    await ordersCollection.updateOne(
      { _id: orderId, stockRestoreClaimedAt: now },
      buildRestoreSuccessUpdate({ storeIdString, now })
    );

    return true;
  } catch (error) {
    const rollbackNow = new Date();

    for (const reservation of restoredReservations.reverse()) {
      try {
        await subtractProductStock(reservation, rollbackNow);
      } catch (rollbackError) {
        console.error(
          "Failed to roll back partial stock restoration",
          rollbackError
        );
      }
    }

    try {
      await ordersCollection.updateOne(
        { _id: orderId, stockRestoreClaimedAt: now },
        { $unset: { stockRestoreClaimedAt: "" } }
      );
    } catch (releaseError) {
      console.error(
        "Failed to release stock restoration claim",
        releaseError
      );
    }

    throw error;
  }
}

export async function restoreReservedStockForOrder({
  orderId: orderIdInput,
  storeId: storeIdInput,
  now = new Date(),
  useTransactions,
} = {}) {
  const orderId = normalizeObjectId(orderIdInput);

  if (!orderId) {
    return false;
  }

  const storeIdString = normalizeStoreId(storeIdInput);
  const canUseTransactions =
    useTransactions === false ? false : await supportsTransactions();

  if (canUseTransactions) {
    return restoreWithTransaction(orderId, now, storeIdString);
  }

  return restoreWithCompensation(orderId, now, storeIdString);
}
