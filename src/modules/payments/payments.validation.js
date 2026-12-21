import {
  DEFAULT_TRANSACTIONS_LIMIT,
  DEFAULT_TRANSACTIONS_PAGE,
  MAX_TRANSACTIONS_LIMIT,
  PAYMENT_SESSION_STATUS,
} from "./payments.constant.js";

const VALID_TRANSACTION_STATUSES = new Set(Object.values(PAYMENT_SESSION_STATUS));

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateTransactionStatusFilter(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw createValidationError("Invalid payment status filter");
  }

  const normalized = value.trim().toUpperCase();

  if (!normalized) {
    return null;
  }

  if (!VALID_TRANSACTION_STATUSES.has(normalized)) {
    throw createValidationError(
      `Invalid payment status. Allowed values: ${Array.from(VALID_TRANSACTION_STATUSES).join(", ")}`
    );
  }

  return normalized;
}

function parsePositiveInteger(value, fieldName) {
  const parsed =
    typeof value === "number" ? value : Number(String(value).trim());

  if (!Number.isInteger(parsed) || parsed < 1) {
    throw createValidationError(`${fieldName} must be a positive integer`);
  }

  return parsed;
}

export function validateTransactionsPage(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return DEFAULT_TRANSACTIONS_PAGE;
  }

  return parsePositiveInteger(value, "page");
}

export function validateTransactionsLimit(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return DEFAULT_TRANSACTIONS_LIMIT;
  }

  const parsed = parsePositiveInteger(value, "limit");
  return Math.min(parsed, MAX_TRANSACTIONS_LIMIT);
}
