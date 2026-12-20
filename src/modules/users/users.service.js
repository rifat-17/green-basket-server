import { findUserById, updateUserById } from "./users.model.js";
import { validateProfileUpdate } from "./users.validation.js";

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
