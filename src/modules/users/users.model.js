import { ObjectId } from "mongodb";

import { db } from "../../config/db.js";
import { STORE_MANAGER_ROLE, USERS_COLLECTION } from "./users.constant.js";

export function getUsersCollection() {
  return db.collection(USERS_COLLECTION);
}

/**
 * Matches a Better Auth user id regardless of whether the document stores
 * `_id` as an ObjectId or as the raw string id. This mirrors the lookup used
 * by verifyToken so both auth paths always resolve the same document.
 */
export function buildUserIdFilter(userId) {
  return ObjectId.isValid(userId)
    ? { $or: [{ _id: new ObjectId(userId) }, { _id: userId }] }
    : { _id: userId };
}

export async function findUserById(userId) {
  return getUsersCollection().findOne(buildUserIdFilter(userId));
}

export async function updateUserById(userId, updates) {
  return getUsersCollection().findOneAndUpdate(
    buildUserIdFilter(userId),
    { $set: updates },
    { returnDocument: "after" }
  );
}

export async function findStoreManagers() {
  return getUsersCollection()
    .find({ role: STORE_MANAGER_ROLE })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
}

export async function updateStoreManagerStatusById(managerId, isActive) {
  return getUsersCollection().findOneAndUpdate(
    {
      $and: [buildUserIdFilter(managerId), { role: STORE_MANAGER_ROLE }],
    },
    {
      $set: {
        isActive,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );
}

export async function findUsersPaginated({ skip, limit }) {
  return Promise.all([
    getUsersCollection()
      .find({})
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    getUsersCollection().countDocuments({}),
  ]);
}

export async function updateUserRoleById(userId, role) {
  return getUsersCollection().findOneAndUpdate(
    buildUserIdFilter(userId),
    {
      $set: {
        role,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );
}

export async function updateUserStatusById(userId, isActive) {
  return getUsersCollection().findOneAndUpdate(
    buildUserIdFilter(userId),
    {
      $set: {
        isActive,
        updatedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );
}
