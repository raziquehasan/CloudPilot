import { pino } from "pino";

// Logger is created without full env validation so the
// module can be imported by tests and tooling that do
// not run the server entrypoint.
export const logger = pino({
  level:
    process.env.LOG_LEVEL ??
    (process.env.NODE_ENV === "production" ? "info" : "debug"),
  redact: {
    paths: [
      "req.headers.authorization",
      "*.token",
      "*.password",
      "*.secret",
    ],
    censor: "[redacted]",
  },
});
