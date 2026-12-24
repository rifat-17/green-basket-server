import { STORE_MANAGER_ROLE, USER_ROLES } from "./users.constant.js";
import {
  findStoreManagers,
  findUserById,
  findUsersPaginated,
  updateStoreManagerStatusById,
  updateUserById,
  updateUserRoleById,
  updateUserStatusById,
} from "./users.model.js";
import {
  validateProfileUpdate,
  validateStoreManagerId,
  validateStoreManagerStatusPayload,
  validateUserId,
  validateUserRolePayload,
  validateUserStatusPayload,
  validateUsersLimit,
  validateUsersPage,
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

export function toAdminUserSummary(user) {
  const role =
    typeof user.role === "string" && USER_ROLES.includes(user.role)
      ? user.role
      : "CUSTOMER";

  return {
    id: String(user._id),
    name: user.name ?? null,
    email: user.email ?? null,
    image: user.image ?? null,
    phone: user.phone ?? null,
    address: user.address ?? null,
    role,
    isActive: typeof user.isActive === "boolean" ? user.isActive : true,
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
  };
}

export async function listUsers({ page, limit } = {}) {
  const currentPage = validateUsersPage(page);
  const pageLimit = validateUsersLimit(limit);
  const skip = (currentPage - 1) * pageLimit;
  const [users, total] = await findUsersPaginated({
    skip,
    limit: pageLimit,
  });
  const totalPages = Math.ceil(total / pageLimit);

  return {
    users: users.map(toAdminUserSummary),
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

export async function updateUserRole({
  adminId,
  userId: userIdInput,
  payload,
} = {}) {
  const userId = validateUserId(userIdInput);
  const { role } = validateUserRolePayload(payload);

  if (String(adminId).toLowerCase() === userId.toLowerCase()) {
    throw createHttpError(400, "You cannot change your own role");
  }

  const updatedUser = await updateUserRoleById(userId, role);

  if (!updatedUser) {
    throw createHttpError(404, "User not found");
  }

  return toAdminUserSummary(updatedUser);
}

export async function updateUserStatus({
  adminId,
  userId: userIdInput,
  payload,
} = {}) {
  const userId = validateUserId(userIdInput);
  const { isActive } = validateUserStatusPayload(payload);

  if (
    !isActive &&
    String(adminId).toLowerCase() === userId.toLowerCase()
  ) {
    throw createHttpError(400, "You cannot deactivate your own account");
  }

  const updatedUser = await updateUserStatusById(userId, isActive);

  if (!updatedUser) {
    throw createHttpError(404, "User not found");
  }

  return toAdminUserSummary(updatedUser);
}
