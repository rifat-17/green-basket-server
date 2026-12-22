const MAX_MESSAGE_LENGTH = 1000;
const MAX_CONVERSATION_HISTORY_LENGTH = 10;
const ALLOWED_ROLES = ["user", "assistant"];

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function validateAiMessage(value) {
  if (typeof value !== "string") {
    throw createValidationError("message is required");
  }

  const message = value.trim();

  if (!message) {
    throw createValidationError("message is required");
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    throw createValidationError(
      `message must not exceed ${MAX_MESSAGE_LENGTH} characters`
    );
  }

  return message;
}

function validateHistoryItem(item, index) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw createValidationError(
      `conversationHistory[${index}] must be an object`
    );
  }

  const role = typeof item.role === "string" ? item.role.trim() : "";

  if (!ALLOWED_ROLES.includes(role)) {
    throw createValidationError(
      `conversationHistory[${index}].role must be 'user' or 'assistant'`
    );
  }

  if (typeof item.content !== "string") {
    throw createValidationError(
      `conversationHistory[${index}].content must be a non-empty string`
    );
  }

  const content = item.content.trim();

  if (!content) {
    throw createValidationError(
      `conversationHistory[${index}].content must not be empty`
    );
  }

  if (content.length > MAX_MESSAGE_LENGTH) {
    throw createValidationError(
      `conversationHistory[${index}].content must not exceed ${MAX_MESSAGE_LENGTH} characters`
    );
  }

  return { role, content };
}

export function validateConversationHistory(value) {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw createValidationError("conversationHistory must be an array");
  }

  if (value.length > MAX_CONVERSATION_HISTORY_LENGTH) {
    throw createValidationError(
      `conversationHistory must not exceed ${MAX_CONVERSATION_HISTORY_LENGTH} messages`
    );
  }

  return value.map((item, index) => validateHistoryItem(item, index));
}

export function validateAiAssistantRequest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw createValidationError("Request body must be an object");
  }

  return {
    message: validateAiMessage(payload.message),
    conversationHistory: validateConversationHistory(
      payload.conversationHistory
    ),
  };
}
