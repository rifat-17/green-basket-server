import {
  ORDER_STATUS,
  ORDER_STATUS_TRANSITIONS,
  PAYMENT_METHOD,
} from "./orders.constant.js";

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateOrderStatusTarget(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw createValidationError("orderStatus is required");
  }

  const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  const validStatuses = Object.values(ORDER_STATUS);

  if (!validStatuses.includes(normalized)) {
    throw createValidationError("Invalid orderStatus");
  }

  return normalized;
}

export function validateOrderStatusTransition(currentStatus, nextStatus) {
  const allowedTransitions =
    ORDER_STATUS_TRANSITIONS[currentStatus] ?? [];

  if (!allowedTransitions.includes(nextStatus)) {
    const error = new Error(
      `Invalid order status transition from ${currentStatus} to ${nextStatus}`
    );
    error.statusCode = 409;
    throw error;
  }

  return nextStatus;
}

function validateRequiredString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw createValidationError(`${fieldName} is required`);
  }

  return value.trim();
}

export function validatePaymentMethod(value) {
  if (value === undefined || value === null) {
    return PAYMENT_METHOD.STRIPE;
  }

  if (typeof value !== "string") {
    throw createValidationError("Invalid paymentMethod");
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return PAYMENT_METHOD.STRIPE;
  }

  const normalized = trimmed.toUpperCase().replace(/[\s-]+/g, "_");
  const validPaymentMethods = Object.values(PAYMENT_METHOD);

  if (!validPaymentMethods.includes(normalized)) {
    throw createValidationError("Invalid paymentMethod");
  }

  return normalized;
}

export function validateDeliveryInfo(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw createValidationError("Delivery information is required");
  }

  return {
    customerName: validateRequiredString(value.customerName, "customerName"),
    contactNumber: validateRequiredString(value.contactNumber, "contactNumber"),
    address: validateRequiredString(value.address, "address"),
  };
}
