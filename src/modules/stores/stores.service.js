import { db } from "../../config/db.js";
import {
  STORE_MANAGER_ROLE,
  USERS_COLLECTION,
} from "./stores.constant.js";
import { getStoresCollection } from "./stores.model.js";
import {
  validateIsActive,
  validateManagerId,
  validateStoreId,
  validateStoreName,
} from "./stores.validation.js";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeRole(value) {
  if (typeof value !== "string") {
    return null;
  }

  return value.trim().toUpperCase().replace(/[\s-]+/g, "_");
}

async function assertAssignableManager(managerId, storeId = null) {
  const manager = await db.collection(USERS_COLLECTION).findOne(
    { _id: managerId },
    { projection: { _id: 1, role: 1 } }
  );

  if (!manager) {
    throw createHttpError(404, "Target user not found");
  }

  if (normalizeRole(manager.role) !== STORE_MANAGER_ROLE) {
    throw createHttpError(400, "Target user must have the STORE_MANAGER role");
  }

  const conflictFilter = { managerId };

  if (storeId) {
    conflictFilter._id = { $ne: storeId };
  }

  const existingStore = await getStoresCollection().findOne(conflictFilter, {
    projection: { _id: 1 },
  });

  if (existingStore) {
    throw createHttpError(409, "Manager is already assigned to another store");
  }
}

async function handleDuplicateManagerError(error) {
  if (error?.code === 11000) {
    throw createHttpError(409, "Manager is already assigned to another store");
  }

  throw error;
}

export async function createStore({ name, managerId, isActive } = {}) {
  const normalizedName = validateStoreName(name);
  const active = validateIsActive(isActive);

  let normalizedManagerId = null;

  if (managerId !== undefined && managerId !== null) {
    normalizedManagerId = validateManagerId(managerId);
    await assertAssignableManager(normalizedManagerId);
  }

  const now = new Date();
  const store = {
    name: normalizedName,
    managerId: normalizedManagerId,
    isActive: active,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await getStoresCollection().insertOne(store);
    return { ...store, _id: result.insertedId };
  } catch (error) {
    return handleDuplicateManagerError(error);
  }
}

export async function assignManagerToStore(storeIdInput, managerIdInput) {
  const storeId = validateStoreId(storeIdInput);
  const managerId = validateManagerId(managerIdInput);

  const store = await getStoresCollection().findOne(
    { _id: storeId },
    { projection: { _id: 1 } }
  );

  if (!store) {
    throw createHttpError(404, "Store not found");
  }

  await assertAssignableManager(managerId, storeId);

  try {
    const updatedStore = await getStoresCollection().findOneAndUpdate(
      { _id: storeId },
      { $set: { managerId, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!updatedStore) {
      throw createHttpError(404, "Store not found");
    }

    return updatedStore;
  } catch (error) {
    return handleDuplicateManagerError(error);
  }
}
