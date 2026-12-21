import { STORE_MANAGER_ROLE } from "./users.constant.js";
import {
  findStoreManagers,
  findUserById,
  updateStoreManagerStatusById,
  updateUserById,
} from "./users.model.js";
import {
  validateProfileUpdate,
  validateStoreManagerId,
  validateStoreManagerStatusPayload,
} from "./users.validation.js";

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function toUserProfile(user) {
  return {
    id: String(user._id),
    name: user.name ?? null,
    email: user.email ?? null,
    image: user.image ?? null,
    phone: user.phone ?? null,
    address: user.address ?? null,
  };
}

export async function getUserProfile(userId) {
  const user = await findUserById(userId);

  if (!user) {
    throw createHttpError(404, "User not found");
  }

  return toUserProfile(user);
}

export async function updateUserProfile(userId, payload) {
  const updates = validateProfileUpdate(payload);

  // Only whitelisted fields from validation plus updatedAt are written;
  // all other fields on the existing user document are preserved.
  const updatedUser = await updateUserById(userId, {
    ...updates,
    updatedAt: new Date(),
  });

  if (!updatedUser) {
    throw createHttpError(404, "User not found");
  }

  return toUserProfile(updatedUser);
}

export function toStoreManagerSummary(user) {
  return {
    id: String(user._id),
    name: user.name ?? null,
    email: user.email ?? null,
    image: user.image ?? null,
    phone: user.phone ?? null,
    address: user.address ?? null,
    role: user.role ?? STORE_MANAGER_ROLE,
    isActive: typeof user.isActive === "boolean" ? user.isActive : true,
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
  };
}

export async function listStoreManagers() {
  const managers = await findStoreManagers();
  return managers.map(toStoreManagerSummary);
}

export async function updateStoreManagerStatus(managerIdInput, payload) {
  const managerId = validateStoreManagerId(managerIdInput);
  const { isActive } = validateStoreManagerStatusPayload(payload);

  const updatedManager = await updateStoreManagerStatusById(
    managerId,
    isActive
  );

  if (!updatedManager) {
    throw createHttpError(404, "Store manager not found");
  }

  return toStoreManagerSummary(updatedManager);
}
