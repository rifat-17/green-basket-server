import {
  getCloudinaryClient,
  PRODUCT_IMAGE_FOLDER,
  PROFILE_IMAGE_FOLDER,
} from "../config/cloudinary.config.js";

async function uploadImageToFolder(buffer, folder) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const error = new Error("Image file is required");
    error.statusCode = 400;
    throw error;
  }

  const cloudinary = getCloudinaryClient();

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;

      if (error) {
        const uploadError = new Error(
          error.message || "Failed to upload image to Cloudinary"
        );
        uploadError.statusCode =
          typeof error.http_code === "number" && error.http_code >= 400
            ? 502
            : 500;
        return reject(uploadError);
      }

      if (!result?.secure_url || !result?.public_id) {
        const uploadError = new Error("Cloudinary upload returned an invalid response");
        uploadError.statusCode = 502;
        return reject(uploadError);
      }

      resolve({
        secure_url: result.secure_url,
        public_id: result.public_id,
      });
    };

    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
      },
      finish
    );

    uploadStream.on("error", finish);
    uploadStream.end(buffer);
  });
}

/**
 * Uploads an image buffer to Cloudinary using a server-side upload stream.
 * Resolves with { secure_url, public_id }.
 */
export async function uploadProductImage(buffer) {
  return uploadImageToFolder(buffer, PRODUCT_IMAGE_FOLDER);
}

/**
 * Uploads a customer profile image buffer to Cloudinary using the shared
 * server-side upload stream. Resolves with { secure_url, public_id }.
 */
export async function uploadProfileImage(buffer) {
  return uploadImageToFolder(buffer, PROFILE_IMAGE_FOLDER);
}

/**
 * Deletes an uploaded image from Cloudinary by its public_id.
 */
export async function deleteProductImage(publicId) {
  if (typeof publicId !== "string" || !publicId.trim()) {
    const error = new Error("Image public_id is required");
    error.statusCode = 400;
    throw error;
  }

  const cloudinary = getCloudinaryClient();
  return cloudinary.uploader.destroy(publicId, { resource_type: "image" });
}
