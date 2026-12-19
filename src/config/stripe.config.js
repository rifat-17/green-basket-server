import Stripe from "stripe";

let cachedStripeClient = null;
let cachedSecretKey = null;

function createConfigError() {
  const error = new Error("Stripe is not configured: set STRIPE_SECRET_KEY");
  error.statusCode = 500;
  return error;
}

/**
 * Reads the Stripe secret key from the server environment.
 * Secret values are never logged or returned to the client.
 */
export function getStripeConfig() {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();

  if (!secretKey) {
    return { configured: false, missing: ["STRIPE_SECRET_KEY"] };
  }

  return { configured: true, secretKey };
}

/**
 * Returns a reusable Stripe client configured with the server secret key,
 * or throws a 500 config error when the key is missing.
 */
export function getStripeClient() {
  const config = getStripeConfig();

  if (!config.configured) {
    throw createConfigError();
  }

  if (!cachedStripeClient || cachedSecretKey !== config.secretKey) {
    cachedStripeClient = new Stripe(config.secretKey);
    cachedSecretKey = config.secretKey;
  }

  return cachedStripeClient;
}
