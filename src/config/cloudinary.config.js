import { v2 as cloudinary } from "cloudinary";

export const PRODUCT_IMAGE_FOLDER = "greenbasket/products";
export const PROFILE_IMAGE_FOLDER = "greenbasket/profiles";

const REQUIRED_ENV_KEYS = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
];

function createConfigError(missingKeys) {
  const error = new Error(
    `Image upload is not configured: set ${missingKeys.join(", ")}`
  );
  error.statusCode = 500;
  return error;
}

/**
 * Reads Cloudinary credentials from the server environment.
 * Returns the missing env key names instead of exposing any values.
 */
export function getCloudinaryConfig() {
  const missing = REQUIRED_ENV_KEYS.filter((key) => !process.env[key]?.trim());

  if (missing.length > 0) {
    return { configured: false, missing };
  }

  return {
    configured: true,
    cloudName: process.env.CLOUDINARY_CLOUD_NAME.trim(),
    apiKey: process.env.CLOUDINARY_API_KEY.trim(),
    apiSecret: process.env.CLOUDINARY_API_SECRET.trim(),
  };
}

/**
 * Returns the configured Cloudinary client or throws a 500 config error.
 * Credentials stay on the server and are never sent to the client.
 */
export function getCloudinaryClient() {
  const config = getCloudinaryConfig();

  if (!config.configured) {
    throw createConfigError(config.missing);
  }

  cloudinary.config({
    cloud_name: config.cloudName,
    api_key: config.apiKey,
    api_secret: config.apiSecret,
    secure: true,
  });

  return cloudinary;
}
