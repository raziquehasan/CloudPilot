import compression from "compression";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { randomUUID } from "node:crypto";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { errorMiddleware } from "./middlewares/error.middleware.js";
import { notFoundMiddleware } from "./middlewares/not-found.middleware.js";
import { apiRateLimiter } from "./middlewares/rate-limit.middleware.js";
import { requestIdMiddleware } from "./middlewares/request-id.middleware.js";
import { apiMetrics } from "./metrics/index.js";
import { routes } from "./routes/index.js";
import { ApiError } from "./utils/api-error.js";

export function createApp(): express.Express {
  if (env.API_RUNTIME_PROFILE !== "primary") {
    throw new Error(
      "The primary API application requires the primary runtime profile.",
    );
  }

  const app = express();
  app.disable("x-powered-by");
  if (env.PUBLIC_EDGE_ENABLED) {
    app.set("trust proxy", (address: string, hop: number) =>
      hop === 0 && (address === "127.0.0.1" || address === "::ffff:127.0.0.1"),
    );
  }
  if (apiMetrics) app.use(apiMetrics.requests);

  app.use(requestIdMiddleware);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.requestId ?? randomUUID(),
    }),
  );

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );

  if (env.PUBLIC_EDGE_ENABLED) {
    app.use((req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("Origin") !== env.corsOrigins[0]) {
        next(new ApiError(403, "Request origin could not be verified", "CSRF_INVALID"));
        return;
      }
      next();
    });
  }

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || env.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new ApiError(403, "CORS origin is not allowed", "CORS_ORIGIN_FORBIDDEN"));
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Request-ID", "X-CSRF-Token", "Idempotency-Key"],
    }),
  );

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true, limit: "1mb" }));
  app.use(cookieParser());
  app.use(compression());
  app.use(apiRateLimiter);
  app.use(routes);

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
}
