import { db } from "../../config/db.js";
import {
  STORE_MANAGER_ROLE,
  USERS_COLLECTION,
} from "./stores.constant.js";
import { getStoresCollection } from "./stores.model.js";
import {
  validateIsActive,
  validateManagerId,
  validateStoreAddress,
  validateStoreContactNumber,
  validateStoreDescription,
  validateStoreEmail,
  validateStoreId,
  validateStoreLogo,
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
    { projection: { _id: 1, role: 1, isActive: 1 } }
  );

  if (!manager) {
    throw createHttpError(404, "Target user not found");
  }

  if (normalizeRole(manager.role) !== STORE_MANAGER_ROLE) {
    throw createHttpError(400, "Target user must have the STORE_MANAGER role");
  }

  const isActive =
    typeof manager.isActive === "boolean" ? manager.isActive : true;

  if (!isActive) {
    throw createHttpError(
      400,
      "Inactive store managers cannot be assigned to a store"
    );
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

export async function createStore({
  name,
  managerId,
  isActive,
  description,
  logo,
  address,
  contactNumber,
  email,
} = {}) {
  const normalizedName = validateStoreName(name);
  const active = validateIsActive(isActive);
  const normalizedDescription = validateStoreDescription(description);
  const normalizedLogo = validateStoreLogo(logo);
  const normalizedAddress = validateStoreAddress(address);
  const normalizedContactNumber = validateStoreContactNumber(contactNumber);
  const normalizedEmail = validateStoreEmail(email);

  let normalizedManagerId = null;

  if (managerId !== undefined && managerId !== null) {
    normalizedManagerId = validateManagerId(managerId);
    await assertAssignableManager(normalizedManagerId);
  }

  const now = new Date();
  const store = {
    name: normalizedName,
    description: normalizedDescription,
    logo: normalizedLogo,
    address: normalizedAddress,
    contactNumber: normalizedContactNumber,
    email: normalizedEmail,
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
  const managerId = validateManagerId(managerIdInput, { allowNull: true });

  const store = await getStoresCollection().findOne(
    { _id: storeId },
    { projection: { _id: 1 } }
  );

  if (!store) {
    throw createHttpError(404, "Store not found");
  }

  if (managerId !== null) {
    await assertAssignableManager(managerId, storeId);
  }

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

function formatAdminStore(doc) {
  const manager = doc.manager ?? null;

  return {
    id: String(doc._id),
    _id: String(doc._id),
    name: doc.name ?? null,
    description: doc.description ?? null,
    logo: doc.logo ?? null,
    address: doc.address ?? null,
    contactNumber: doc.contactNumber ?? null,
    email: doc.email ?? null,
    isActive: typeof doc.isActive === "boolean" ? doc.isActive : true,
    managerId: doc.managerId ? String(doc.managerId) : null,
    manager: manager
      ? {
          id: String(manager._id),
          name: manager.name ?? null,
          email: manager.email ?? null,
          phone: manager.phone ?? null,
          isActive:
            typeof manager.isActive === "boolean" ? manager.isActive : true,
        }
      : null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

export async function listPublicStores() {
  const stores = await getStoresCollection()
    .find(
      { isActive: { $ne: false } },
      { projection: { _id: 1, name: 1 } }
    )
    .sort({ name: 1 })
    .toArray();

  return stores.map((store) => ({
    id: String(store._id),
    _id: String(store._id),
    name: store.name ?? null,
  }));
}

export async function listAdminStores() {
  const stores = await getStoresCollection()
    .aggregate([
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $lookup: {
          from: USERS_COLLECTION,
          let: { storeManagerId: "$managerId" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ["$$storeManagerId", null] },
                    {
                      $or: [
                        { $eq: ["$_id", "$$storeManagerId"] },
                        {
                          $eq: [
                            { $toString: "$_id" },
                            { $toString: "$$storeManagerId" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            {
              $project: {
                _id: 1,
                name: 1,
                email: 1,
                phone: 1,
                isActive: 1,
              },
            },
          ],
          as: "manager",
        },
      },
      {
        $addFields: {
          manager: { $arrayElemAt: ["$manager", 0] },
        },
      },
    ])
    .toArray();

  return stores.map(formatAdminStore);
}
