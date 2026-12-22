import { getGeminiClient, getGeminiConfig } from "../../config/gemini.config.js";
import { getProductsCollection } from "../products/products.model.js";

const MAX_HISTORY_MESSAGES = 10;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_CATALOGUE_PRODUCTS = 20;
const MAX_DESCRIPTION_PREVIEW_LENGTH = 240;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "for",
  "from",
  "get",
  "have",
  "how",
  "i",
  "in",
  "is",
  "it",
  "list",
  "me",
  "my",
  "need",
  "of",
  "on",
  "or",
  "please",
  "recommend",
  "show",
  "some",
  "suggest",
  "that",
  "the",
  "this",
  "to",
  "want",
  "what",
  "which",
  "with",
  "you",
  "your",
]);

const CATALOGUE_PROJECTION = {
  _id: 1,
  name: 1,
  description: 1,
  unit: 1,
  price: 1,
  discountedPrice: 1,
  stockQuantity: 1,
  storeId: 1,
  storeName: 1,
  categoryName: 1,
};

export const GROCERY_ASSISTANT_SYSTEM_INSTRUCTION = `You are GreenBasket's helpful grocery and kitchen assistant.
Help shoppers with:
- Grocery Q&A: ingredient facts, freshness, storage tips, and food safety basics.
- Meal suggestions: practical recipes and meal ideas tailored to dietary preferences, time, or ingredients on hand.
- Weekly shopping lists: organized, categorized grocery lists with sensible quantities.
- Product recommendations: suggest items ONLY from the supplied "Available GreenBasket catalogue products" JSON context.
- Alternatives and substitutions: ingredient swaps for dietary needs, allergies, or out-of-stock items.
- Unit and quantity guidance: conversions between grams, kilograms, ounces, pounds, cups, liters, and pieces, plus portion scaling.

Strict grounding rules:
1. Recommend ONLY products present in the supplied GreenBasket catalogue context.
2. Never invent or guess product names, prices, stock availability, store names, or product IDs.
3. Every recommended product MUST reference its exact catalogue \`_id\` in \`recommendedProductIds\`.
4. Clearly distinguish general grocery/cooking advice from actual GreenBasket product recommendations (e.g., separate general ingredient tips from specific GreenBasket catalogue items).
5. If no matching product is in the supplied catalogue, say so honestly and return an empty \`recommendedProductIds\` array.

Respond with JSON matching:
{
  "reply": "Clear, concise, practical response for the shopper.",
  "recommendedProductIds": ["exact_catalogue_product_id"]
}`;

const ASSISTANT_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    reply: {
      type: "string",
      description: "Helpful response clearly separating general advice from GreenBasket catalogue recommendations.",
    },
    recommendedProductIds: {
      type: "array",
      items: { type: "string" },
      description: "Exact _id values of recommended products from the supplied catalogue context.",
    },
  },
  required: ["reply", "recommendedProductIds"],
};

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sanitizeMessage(value) {
  if (typeof value !== "string") {
    throw createHttpError(400, "message is required");
  }

  const trimmed = value.trim();

  if (!trimmed) {
    throw createHttpError(400, "message is required");
  }

  return trimmed.slice(0, MAX_MESSAGE_LENGTH);
}

function sanitizeConversationHistory(history) {
  if (!Array.isArray(history)) {
    return [];
  }

  return history
    .slice(-MAX_HISTORY_MESSAGES)
    .reduce((acc, item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return acc;
      }

      const role = typeof item.role === "string" ? item.role.trim() : "";
      if (role !== "user" && role !== "assistant") {
        return acc;
      }

      const content =
        typeof item.content === "string"
          ? item.content.trim().slice(0, MAX_MESSAGE_LENGTH)
          : "";
      if (!content) {
        return acc;
      }

      acc.push({
        role: role === "assistant" ? "model" : "user",
        parts: [{ text: content }],
      });
      return acc;
    }, []);
}

function mapGeminiError(error) {
  if (error?.statusCode === 500 && !error?.status) {
    return error;
  }

  const status = Number(error?.status ?? error?.code);
  const rawMessage = String(error?.message || "").toLowerCase();

  if (
    status === 429 ||
    rawMessage.includes("resource_exhausted") ||
    rawMessage.includes("rate limit") ||
    rawMessage.includes("quota") ||
    rawMessage.includes("too many requests")
  ) {
    return createHttpError(
      429,
      "AI assistant rate limit reached. Please try again shortly."
    );
  }

  if (
    status === 401 ||
    status === 403 ||
    rawMessage.includes("api key") ||
    rawMessage.includes("permission_denied") ||
    rawMessage.includes("unauthenticated")
  ) {
    return createHttpError(
      502,
      "AI assistant is temporarily unavailable due to a configuration issue."
    );
  }

  if (
    status === 503 ||
    status === 504 ||
    rawMessage.includes("unavailable") ||
    rawMessage.includes("deadline_exceeded") ||
    rawMessage.includes("timeout")
  ) {
    return createHttpError(
      503,
      "AI assistant is temporarily unavailable. Please try again shortly."
    );
  }

  return createHttpError(
    502,
    "Failed to generate AI assistant response. Please try again."
  );
}

function buildUserPromptWithCatalogue(message, catalogueProducts) {
  const catalogueJson = JSON.stringify(catalogueProducts);

  return [
    "Available GreenBasket catalogue products (JSON):",
    catalogueJson,
    "",
    `Customer message: ${message}`,
  ].join("\n");
}

function validateRecommendedProducts(recommendedIds, catalogueProducts) {
  if (!Array.isArray(recommendedIds) || catalogueProducts.length === 0) {
    return [];
  }

  const catalogueById = new Map(
    catalogueProducts
      .filter((product) => product && product._id)
      .map((product) => [product._id, product])
  );

  const seenIds = new Set();
  const validatedProducts = [];

  for (const rawId of recommendedIds) {
    if (typeof rawId !== "string") {
      continue;
    }

    const id = rawId.trim();
    if (!id || seenIds.has(id)) {
      continue;
    }

    const matchedProduct = catalogueById.get(id);
    if (matchedProduct) {
      seenIds.add(id);
      validatedProducts.push(matchedProduct);
    }
  }

  return validatedProducts;
}

function parseAndValidateAssistantResponse(rawText, catalogueProducts) {
  const text = typeof rawText === "string" ? rawText.trim() : "";

  if (!text) {
    throw createHttpError(
      502,
      "AI assistant returned an empty response. Please try again."
    );
  }

  try {
    const parsed = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.reply === "string" &&
      parsed.reply.trim()
    ) {
      return {
        reply: parsed.reply.trim(),
        recommendedProducts: validateRecommendedProducts(
          parsed.recommendedProductIds,
          catalogueProducts
        ),
      };
    }
  } catch {
    // Fallback to plain-text handling if provider returns non-JSON text
  }

  return {
    reply: text,
    recommendedProducts: [],
  };
}

export async function generateAssistantReply({
  message,
  conversationHistory = [],
} = {}) {
  const sanitizedMessage = sanitizeMessage(message);
  const sanitizedHistory = sanitizeConversationHistory(conversationHistory);

  const { model } = getGeminiConfig();
  const client = getGeminiClient();

  const catalogueProducts = await getRelevantCatalogueProducts(sanitizedMessage);
  const userPrompt = buildUserPromptWithCatalogue(
    sanitizedMessage,
    catalogueProducts
  );

  const contents = [
    ...sanitizedHistory,
    { role: "user", parts: [{ text: userPrompt }] },
  ];

  let response;
  try {
    response = await client.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: GROCERY_ASSISTANT_SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseJsonSchema: ASSISTANT_RESPONSE_SCHEMA,
      },
    });
  } catch (error) {
    throw mapGeminiError(error);
  }

  const { reply, recommendedProducts } = parseAndValidateAssistantResponse(
    response?.text,
    catalogueProducts
  );

  return {
    reply,
    model,
    recommendedProducts,
  };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSearchKeywords(message) {
  if (typeof message !== "string") {
    return [];
  }

  const tokens = message
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));

  return [...new Set(tokens)].slice(0, 6);
}

function sanitizeText(value, maxLength) {
  if (typeof value !== "string") {
    return "";
  }

  const trimmed = value.trim();
  if (!maxLength || trimmed.length <= maxLength) {
    return trimmed;
  }

  return `${trimmed.slice(0, maxLength - 3).trimEnd()}...`;
}

function toFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizeCatalogueProduct(product) {
  const price = toFiniteNumber(product?.price);
  const discountedPrice =
    product?.discountedPrice !== null && product?.discountedPrice !== undefined
      ? toFiniteNumber(product.discountedPrice)
      : null;
  const effectivePrice = discountedPrice !== null ? discountedPrice : price;

  return {
    _id: product?._id ? String(product._id) : "",
    name: sanitizeText(product?.name, 160),
    description: sanitizeText(
      product?.description,
      MAX_DESCRIPTION_PREVIEW_LENGTH
    ),
    unit: sanitizeText(product?.unit, 40),
    price,
    discountedPrice,
    effectivePrice,
    stockQuantity: toFiniteNumber(product?.stockQuantity) ?? 0,
    storeId: product?.storeId ? String(product.storeId) : "",
    storeName: sanitizeText(product?.storeName, 120),
    categoryName: sanitizeText(product?.categoryName, 120),
  };
}

export async function getRelevantCatalogueProducts(input = "") {
  const { message = "", limit = MAX_CATALOGUE_PRODUCTS } =
    typeof input === "string"
      ? { message: input }
      : input && typeof input === "object"
        ? input
        : {};

  const resolvedLimit =
    Number.isInteger(limit) && limit > 0
      ? Math.min(limit, MAX_CATALOGUE_PRODUCTS)
      : MAX_CATALOGUE_PRODUCTS;

  const baseFilter = {
    availability: true,
    stockQuantity: { $gt: 0 },
  };

  const productsCollection = getProductsCollection();
  const keywords = extractSearchKeywords(message);
  let matchedProducts = [];

  if (keywords.length > 0) {
    const keywordRegex = new RegExp(
      keywords.map(escapeRegex).join("|"),
      "i"
    );

    matchedProducts = await productsCollection
      .find(
        {
          ...baseFilter,
          $or: [
            { name: keywordRegex },
            { description: keywordRegex },
            { categoryName: keywordRegex },
            { storeName: keywordRegex },
          ],
        },
        { projection: CATALOGUE_PROJECTION }
      )
      .sort({ createdAt: -1 })
      .limit(resolvedLimit)
      .toArray();
  }

  if (matchedProducts.length < resolvedLimit) {
    const remaining = resolvedLimit - matchedProducts.length;
    const excludeIds = matchedProducts
      .map((product) => product._id)
      .filter(Boolean);

    const fallbackFilter =
      excludeIds.length > 0
        ? { ...baseFilter, _id: { $nin: excludeIds } }
        : baseFilter;

    const fallbackProducts = await productsCollection
      .find(fallbackFilter, { projection: CATALOGUE_PROJECTION })
      .sort({ createdAt: -1 })
      .limit(remaining)
      .toArray();

    matchedProducts = [...matchedProducts, ...fallbackProducts];
  }

  return matchedProducts.map(sanitizeCatalogueProduct);
}
