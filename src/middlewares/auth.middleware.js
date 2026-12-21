import { ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { db } from "../config/db.js";

/**
 * Authentication / authorization middleware.
 *
 * Tokens are Better Auth JWTs issued by the `jwt` plugin:
 *   - issue: GET {BETTER_AUTH_URL}/api/auth/token  -> { token }
 *   - keys:  GET {BETTER_AUTH_URL}/api/auth/jwks
 *
 * The token is verified against the Better Auth JWKS endpoint, so no signing
 * secret is duplicated here. The subject (`sub`) is the Better Auth user id;
 * the role is always read from MongoDB so it cannot be spoofed by the client
 * and stays correct when an account's role changes.
 */

const VALID_ROLES = ["CUSTOMER", "STORE_MANAGER", "ADMIN"];
const DEFAULT_ALGORITHMS = ["EdDSA"];
const DEFAULT_JWKS_PATH = "/api/auth/jwks";

let cachedJwks = null;
let cachedJwksUrl = null;

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function parseRole(value) {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, "_");

  return VALID_ROLES.includes(normalized) ? normalized : null;
}

function normalizeRole(value) {
  return parseRole(value) ?? "CUSTOMER";
}

function getAuthConfig() {
  const baseUrl = (process.env.BETTER_AUTH_URL || "").replace(/\/+$/, "");
  const jwksUrl =
    process.env.BETTER_AUTH_JWKS_URL || (baseUrl ? `${baseUrl}${DEFAULT_JWKS_PATH}` : "");

  const algorithms = (process.env.BETTER_AUTH_JWT_ALGORITHMS || "")
    .split(",")
    .map((algorithm) => algorithm.trim())
    .filter(Boolean);

  return {
    jwksUrl,
    issuer: process.env.BETTER_AUTH_JWT_ISSUER || baseUrl || undefined,
    audience: process.env.BETTER_AUTH_JWT_AUDIENCE || baseUrl || undefined,
    algorithms: algorithms.length > 0 ? algorithms : DEFAULT_ALGORITHMS,
  };
}

function getJwks(jwksUrl) {
  if (!cachedJwks || cachedJwksUrl !== jwksUrl) {
    cachedJwks = createRemoteJWKSet(new URL(jwksUrl), {
      cacheMaxAge: 10 * 60 * 1000,
      cooldownDuration: 30 * 1000,
      timeoutDuration: 5 * 1000,
    });
    cachedJwksUrl = jwksUrl;
  }

  return cachedJwks;
}

function getBearerToken(req) {
  const header = req.headers?.authorization;

  if (typeof header !== "string") {
    return null;
  }

  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();

  return token || null;
}

async function findUserById(userId) {
  const filter = ObjectId.isValid(userId)
    ? { $or: [{ _id: new ObjectId(userId) }, { _id: userId }] }
    : { _id: userId };

  return db.collection("user").findOne(filter, {
    projection: { name: 1, email: 1, image: 1, role: 1, isActive: 1 },
  });
}

/**
 * Verifies the Bearer JWT and attaches the authenticated user to req.user.
 * Responds 401 for a missing, invalid or expired token.
 */
export async function verifyToken(req, res, next) {
  try {
    const token = getBearerToken(req);

    if (!token) {
      throw createHttpError(401, "Authentication required");
    }

    const { jwksUrl, issuer, audience, algorithms } = getAuthConfig();

    if (!jwksUrl) {
      throw createHttpError(
        500,
        "Authentication is not configured: set BETTER_AUTH_URL (or BETTER_AUTH_JWKS_URL) to the Better Auth base URL"
      );
    }

    let payload;

    try {
      ({ payload } = await jwtVerify(token, getJwks(jwksUrl), {
        issuer,
        audience,
        algorithms,
      }));
    } catch {
      throw createHttpError(401, "Invalid or expired token");
    }

    const userId = typeof payload.sub === "string" ? payload.sub : null;

    if (!userId) {
      throw createHttpError(401, "Invalid or expired token");
    }

    const user = await findUserById(userId);

    if (!user) {
      throw createHttpError(401, "Invalid or expired token");
    }

    const role = normalizeRole(user.role);
    const isActive = typeof user.isActive === "boolean" ? user.isActive : true;

    if (role === "STORE_MANAGER" && !isActive) {
      throw createHttpError(403, "Your store manager account is inactive");
    }

    req.user = {
      id: String(user._id),
      name: user.name ?? null,
      email: user.email ?? null,
      image: user.image ?? null,
      role,
      isActive,
    };

    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Restricts a route to the given roles. Must run after verifyToken.
 * Responds 403 when the authenticated user lacks the required role.
 *
 * Standard route pattern:
 *   router.post("/path", verifyToken, authorizeRoles("STORE_MANAGER"), handler)
 *
 * Unknown role names throw at route-registration time instead of silently
 * falling back to a valid role. If misordered before verifyToken, the
 * middleware fails closed with 401 because req.user is absent.
 *
 * @param  {...string} roles e.g. authorizeRoles("STORE_MANAGER", "ADMIN")
 */
export function authorizeRoles(...roles) {
  const allowedRoles = new Set();

  for (const role of roles) {
    const normalized = parseRole(role);

    if (!normalized) {
      throw new TypeError(`authorizeRoles received an unknown role: ${String(role)}`);
    }

    allowedRoles.add(normalized);
  }

  if (allowedRoles.size === 0) {
    throw new TypeError("authorizeRoles requires at least one role");
  }

  return (req, res, next) => {
    if (!req.user) {
      return next(createHttpError(401, "Authentication required"));
    }

    if (!allowedRoles.has(req.user.role)) {
      return next(
        createHttpError(403, "You do not have permission to access this resource")
      );
    }

    next();
  };
}
