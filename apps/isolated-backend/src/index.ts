import { accessSync, constants, mkdirSync } from "node:fs";
import { createServer } from "./server.js";
import { loadEnv } from "./env.js";
import { logger } from "./log.js";

const env = loadEnv();
mkdirSync(env.WORK_ROOT, { recursive: true, mode: 0o700 });
accessSync(env.WORK_ROOT, constants.R_OK | constants.W_OK | constants.X_OK);
const app = createServer(env);

const server = app.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, backendId: env.BACKEND_ID },
    "Isolated execution backend listening",
  );
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Isolated backend shutting down");
  const deadline = setTimeout(() => {
    logger.error("Isolated backend shutdown timed out");
    process.exit(1);
  }, 10_000).unref();
  server.close(async (err) => {
    try {
      if (err) throw err;
      await app.flushState();
    } catch (err) {
      logger.error({ err }, "Isolated backend failed to flush durable state");
      process.exit(1);
    }
    clearTimeout(deadline);
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
