// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const statusCode = err.statusCode || 500;
  const isServerError = statusCode >= 500;

  const message =
    isServerError && process.env.NODE_ENV === "production"
      ? "Internal server error"
      : err.message || "Internal server error";

  if (isServerError) {
    console.error(err);
  }

  res.status(statusCode).json({
    success: false,
    message,
  });
};
