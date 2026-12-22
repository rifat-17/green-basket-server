import { GoogleGenAI } from "@google/genai";

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

let cachedGeminiClient = null;
let cachedApiKey = null;

function createConfigError() {
  const error = new Error("AI assistant is temporarily unavailable.");
  error.statusCode = 500;
  return error;
}

/**
 * Reads Gemini API credentials and model name from the server environment.
 * Secret values are never logged or returned to the client.
 */
export function getGeminiConfig() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;

  if (!apiKey) {
    return { configured: false, missing: ["GEMINI_API_KEY"], model };
  }

  return { configured: true, apiKey, model };
}

/**
 * Returns a reusable GoogleGenAI client configured with the server API key,
 * or throws a 500 config error when the key is missing.
 */
export function getGeminiClient() {
  const config = getGeminiConfig();

  if (!config.configured) {
    throw createConfigError();
  }

  if (!cachedGeminiClient || cachedApiKey !== config.apiKey) {
    cachedGeminiClient = new GoogleGenAI({ apiKey: config.apiKey });
    cachedApiKey = config.apiKey;
  }

  return cachedGeminiClient;
}
