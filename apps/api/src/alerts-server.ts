import { createServer } from "node:http";

import { disconnectDatabase } from "@cloudpilot/database";

import { createAlertsApp } from "./alerts-app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = createAlertsApp();

const httpServer = createServer(
  {
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 16_384,
  },
  app,
);

httpServer.maxHeadersCount = 100;

let isShuttingDown = false;
let shutdownExitCode = 0;

/**
 * Stop accepting requests, drain active connections,
 * and disconnect PostgreSQL within a bounded deadline.
 */
async function shutdown(
  exitCode: number,
  signal: string,
): Promise<void> {
  shutdownExitCode = Math.max(
    shutdownExitCode,
    exitCode,
  );

  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;

  logger.info(
    { signal },
    "Dedicated Alerts shutdown started",
  );

  const timeout = setTimeout(() => {
    logger.error(
      { signal },
      "Dedicated Alerts shutdown deadline exceeded",
    );

    httpServer.closeAllConnections();

    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  try {
    if (httpServer.listening) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });

        httpServer.closeIdleConnections();
      });
    }
  } catch {
    shutdownExitCode = 1;

    logger.error(
      "Dedicated Alerts HTTP shutdown failed",
    );

    httpServer.closeAllConnections();
  }

  try {
    await disconnectDatabase();
  } catch {
    shutdownExitCode = 1;

    logger.error(
      "Dedicated Alerts database shutdown failed",
    );
  } finally {
    clearTimeout(timeout);

    logger.info(
      {
        signal,
        exitCode: shutdownExitCode,
      },
      "Dedicated Alerts shutdown completed",
    );

    process.exit(shutdownExitCode);
  }
}

httpServer.on("error", () => {
  logger.fatal(
    {
      host: env.HOST,
      port: env.PORT,
    },
    "Dedicated Alerts HTTP server failed",
  );

  void shutdown(1, "httpServerError");
});

process.on("SIGTERM", () => {
  void shutdown(0, "SIGTERM");
});

process.on("SIGINT", () => {
  void shutdown(0, "SIGINT");
});

process.on("unhandledRejection", () => {
  logger.fatal(
    "Dedicated Alerts unhandled rejection",
  );

  void shutdown(1, "unhandledRejection");
});

process.on("uncaughtException", () => {
  logger.fatal(
    "Dedicated Alerts uncaught exception",
  );

  void shutdown(1, "uncaughtException");
});

httpServer.listen(
  env.PORT,
  env.HOST,
  () => {
    if (isShuttingDown) {
      return;
    }

    logger.info(
      {
        host: env.HOST,
        port: env.PORT,
        runtime: env.API_RUNTIME_PROFILE,
        apiVersion: env.API_VERSION,
      },
      "CloudPilot Dedicated Alerts API started",
    );
  },
);
