import multer from "multer";

export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

const allowedTypes = new Set(ALLOWED_IMAGE_MIME_TYPES);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_SIZE_BYTES,
    files: 1,
  },
  fileFilter(req, file, cb) {
    if (!allowedTypes.has(file.mimetype)) {
      const error = new Error("Only JPEG, PNG and WebP images are allowed");
      error.statusCode = 400;
      return cb(error);
    }

    cb(null, true);
  },
});

function toHttpError(error) {
  if (error instanceof multer.MulterError) {
    const statusCode = 400;
    if (error.code === "LIMIT_FILE_SIZE") {
      const sizeError = new Error("Image size must not exceed 5 MB");
      sizeError.statusCode = statusCode;
      return sizeError;
    }

    const uploadError = new Error(error.message || "Invalid image upload");
    uploadError.statusCode = statusCode;
    return uploadError;
  }

  if (error && !error.statusCode) {
    error.statusCode = 400;
  }

  return error;
}

/**
 * Accepts a single image file under `fieldName` as multipart/form-data.
 * Stores the file in memory on `req.file` for server-side Cloudinary upload.
 * Rejects non JPEG/PNG/WebP files and files larger than 5 MB.
 */
export function uploadSingleImage(fieldName = "image") {
  const handler = upload.single(fieldName);

  return (req, res, next) => {
    handler(req, res, (error) => {
      if (error) {
        return next(toHttpError(error));
      }

      next();
    });
  };
}
