import compression from "compression";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { randomUUID } from "node:crypto";

import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { loadAlertConfig } from "./alerting/config.js";
import { alertRouter } from "./controllers/alert.controller.js";
import { alertsLiveness, alertsReadiness } from "./controllers/alerts-health.controller.js";

import { errorMiddleware } from "./middlewares/error.middleware.js";
import { notFoundMiddleware } from "./middlewares/not-found.middleware.js";
import { apiRateLimiter } from "./middlewares/rate-limit.middleware.js";
import { requestIdMiddleware } from "./middlewares/request-id.middleware.js";

import { ApiError } from "./utils/api-error.js";

const CANONICAL_ORIGIN = "https://getcloudpilot.in";

const SAFE_METHODS = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
]);

/**
 * Fail closed unless this process is explicitly configured
 * as the dedicated production Alerts API.
 */
export function assertAlertsRuntimeConfiguration(): void {
  const config = loadAlertConfig();

  if (
    env.NODE_ENV !== "production" ||
    env.API_RUNTIME_PROFILE !== "alerts" ||
    !env.PUBLIC_EDGE_ENABLED ||
    !env.DEDICATED_ALERTS_API_ENABLED ||
    env.HOST !== "127.0.0.1" ||
    env.PORT !== 8102 ||
    env.API_VERSION !== "v1" ||
    env.DEPLOYMENT_LOGS_ENABLED ||
    env.corsOrigins.length !== 1 ||
    env.corsOrigins[0] !== CANONICAL_ORIGIN
  ) {
    throw new Error(
      "Invalid dedicated Alerts runtime configuration.",
    );
  }

  if (
    !config.persistenceEnabled ||
    !config.apiEnabled ||
    config.evaluationEnabled
  ) {
    throw new Error(
      "Invalid dedicated Alerts feature configuration.",
    );
  }
}

/**
 * Dedicated HTTP application for Alerts only.
 *
 * Reuses existing authentication, authorization, CSRF,
 * transactional persistence and response contracts.
 *
 * Does not mount the primary API router.
 */
export function createAlertsApp(): express.Express {
  assertAlertsRuntimeConfiguration();

  const app = express();

  app.disable("x-powered-by");

  // Trust only the immediate local reverse proxy.
  app.set(
    "trust proxy",
    (address: string, hop: number) =>
      hop === 0 &&
      (
        address === "127.0.0.1" ||
        address === "::ffff:127.0.0.1"
      ),
  );

  app.use(requestIdMiddleware);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) =>
        req.requestId ?? randomUUID(),
    }),
  );

  app.use(
    helmet({
      crossOriginResourcePolicy: {
        policy: "cross-origin",
      },
    }),
  );

  // Alert responses must never be cached.
  // Mutations require the exact canonical browser origin.
  app.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");

    if (
      !SAFE_METHODS.has(req.method) &&
      req.get("Origin") !== CANONICAL_ORIGIN
    ) {
      next(
        new ApiError(
          403,
          "Request origin could not be verified",
          "CSRF_INVALID",
        ),
      );
      return;
    }

    next();
  });

  app.use(
    cors({
      origin(origin, callback) {
        if (
          !origin ||
          origin === CANONICAL_ORIGIN
        ) {
          callback(null, true);
          return;
        }

        callback(
          new ApiError(
            403,
            "CORS origin is not allowed",
            "CORS_ORIGIN_FORBIDDEN",
          ),
        );
      },

      credentials: true,

      methods: [
        "GET",
        "HEAD",
        "POST",
        "OPTIONS",
      ],

      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Request-ID",
        "X-CSRF-Token",
        "Idempotency-Key",
      ],
    }),
  );

  app.use(express.json({
    limit: "1mb",
  }));

  app.use(express.urlencoded({
    extended: true,
    limit: "1mb",
  }));

  app.use(cookieParser());
  app.use(compression());
  app.get("/internal/health/live", alertsLiveness);
  app.get("/internal/health/ready", alertsReadiness);

  app.use(apiRateLimiter);

  // Only the existing Alerts HTTP contract is mounted.
  app.use(
    `/api/${env.API_VERSION}/alerts`,
    alertRouter,
  );

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
}
