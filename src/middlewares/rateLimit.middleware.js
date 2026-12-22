const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 30;
const DEFAULT_MESSAGE = "Too many requests. Please try again shortly.";
const MAX_TRACKED_KEYS = 5000;

function defaultKeyGenerator(req) {
  if (req?.user?.id) {
    return `user:${String(req.user.id)}`;
  }

  return `ip:${req?.ip || req?.socket?.remoteAddress || "unknown"}`;
}

/**
 * Creates an in-memory fixed-window rate-limiting middleware.
 *
 * Uses `req.user.id` when available and falls back to `req.ip`.
 * Responds with HTTP 429, a `Retry-After` header (in seconds), and
 * the standard `{ success: false, message }` JSON envelope.
 */
export function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  max = DEFAULT_MAX_REQUESTS,
  message = DEFAULT_MESSAGE,
  keyGenerator = defaultKeyGenerator,
  now = Date.now,
} = {}) {
  const hits = new Map();

  function pruneExpired(currentTime) {
    for (const [key, entry] of hits.entries()) {
      if (currentTime >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }

  const rateLimiter = (req, res, next) => {
    const currentTime = now();

    if (hits.size >= MAX_TRACKED_KEYS) {
      pruneExpired(currentTime);
    }

    const key = String(keyGenerator(req));
    const existing = hits.get(key);

    if (!existing || currentTime >= existing.resetAt) {
      hits.set(key, {
        count: 1,
        resetAt: currentTime + windowMs,
      });
      return next();
    }

    if (existing.count < max) {
      existing.count += 1;
      return next();
    }

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.resetAt - currentTime) / 1000)
    );

    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      message,
    });
  };

  rateLimiter.reset = () => {
    hits.clear();
  };

  return rateLimiter;
}

export const aiAssistantRateLimiter = createRateLimiter({
  windowMs: DEFAULT_WINDOW_MS,
  max: DEFAULT_MAX_REQUESTS,
  message:
    "Too many AI assistant requests. Please wait a few minutes and try again.",
});
