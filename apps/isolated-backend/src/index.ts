import { createServer } from "./server.js";
import { loadEnv } from "./env.js";
import { logger } from "./log.js";

const env = loadEnv();
const app = createServer(env);

const server = app.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, backendId: env.BACKEND_ID },
    "Isolated execution backend listening",
  );
});

function shutdown(signal: string): void {
  logger.info({ signal }, "Isolated backend shutting down");
  server.close(() => {
    void app.flushState().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
