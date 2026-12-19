function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function validateRequiredString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw createValidationError(`${fieldName} is required`);
  }

  return value.trim();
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
