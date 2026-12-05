import { rateLimit } from "express-rate-limit";
import { env } from "../config/env.js";
import { ApiError } from "../utils/api-error.js";

const authBase = `/api/${env.API_VERSION}/auth`;
const installationsBase = `/api/${env.API_VERSION}/github/installations`;
const oauthPaths = new Set([
  `${authBase}/github/start`, `${authBase}/github/callback`,
  `${installationsBase}/install`, `${installationsBase}/start`,
  `${installationsBase}/callback`, `${installationsBase}/authorize/callback`,
]);
export const sessionCheckPath = `${authBase}/session`;

export const apiRateLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  limit: env.RATE_LIMIT_MAX,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: req => {
    const path = req.path.toLowerCase().replace(/\/$/u, "");
    return (req.method === "GET" && (path === sessionCheckPath || oauthPaths.has(path))) ||
      (req.method === "POST" && (path === `${authBase}/login` || path === `${authBase}/register`));
  },
  handler: (_req, _res, _next, options) => {
    throw new ApiError(
      options.statusCode,
      "Too many requests. Please try again later.",
      "RATE_LIMIT_EXCEEDED",
    );
  },
});

export const oauthRateLimiter = rateLimit({
  windowMs: 5 * 60_000, limit: 45, standardHeaders: "draft-8", legacyHeaders: false,
  message: { success: false, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many GitHub authorization requests. Please try again later." } },
});

export const sessionCheckLimiter = rateLimit({
  windowMs: 60_000, limit: 300, standardHeaders: "draft-8", legacyHeaders: false,
  message: { success: false, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many session checks. Please try again later." } },
});
