import { readFileSync } from "node:fs";
import { createMetricsServer } from "@cloudpilot/metrics";
import { createDockerObservationSource } from "./observations.mjs";
import { createObservationHistory } from "./history.mjs";
import { collectPeriodically, infrastructureRegistry } from "./sampler.mjs";
import { resolveInfrastructurePlan } from "./plan.mjs";

function readToken(path) {
  const token = readFileSync(path, "utf8").trim();
  if (!/^[a-zA-Z0-9_-]{43,128}$/.test(token)) throw Error("Invalid bearer credential");
  return token;
}

async function run() {
  const config = JSON.parse(readFileSync(process.env.CLOUDPILOT_INFRA_CONFIG, "utf8"));
  const token = readToken(process.env.CLOUDPILOT_INFRA_TOKEN_FILE);
  const observationTokenFile = process.env.CLOUDPILOT_INFRA_OBSERVATION_TOKEN_FILE;
  const observationToken = observationTokenFile ? readToken(observationTokenFile) : undefined;
  const { sources, inventory } = resolveInfrastructurePlan(config);
  if (observationToken !== undefined && observationToken === token) {
    throw Error("Docker observations require a separate bearer credential");
  }
  if (observationToken !== undefined && inventory === undefined) {
    throw Error("Docker observations require a container inventory");
  }
  const plans = sources.map((source) => {
    const registry = infrastructureRegistry();
    const history = source.slotted && observationToken && process.env.CLOUDPILOT_INFRA_HISTORY_ENABLED === "true"
      ? createObservationHistory(createDockerObservationSource(inventory, { includeCpu: true }))
      : undefined;
    const observations = source.slotted && observationToken
      ? { token: observationToken, read: createDockerObservationSource(inventory), history: history?.read }
      : undefined;
    return {
      ...source,
      history,
      sampler: collectPeriodically({ ...source, registry }),
      server: createMetricsServer(registry, token, observations),
    };
  });

  let stopping;
  const stop = () => stopping ??= Promise.all(plans.map(async ({ server, sampler, history }) => {
    const closing = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await Promise.all([sampler.stop(), history?.stop(), closing]);
  }));
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    for (const { server, port: listenPort } of plans) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, "127.0.0.1", () => {
          server.removeListener("error", reject);
          server.on("error", () => { console.error("Infrastructure metrics listener failed"); process.exitCode = 1; void stop(); });
          resolve();
        });
      });
      if (stopping) break;
    }
    if (!stopping) {
      for (const { sampler, history } of plans) {
        sampler.start();
        history?.start();
      }
      console.log("Infrastructure metrics listeners ready on loopback");
    }
  } catch {
    await stop();
    throw Error("Metrics listener startup failed");
  }
}

try { await run(); }
catch (err) {
  console.error("Infrastructure metrics unavailable; check private configuration and loopback listeners", err);
  process.exitCode = 1;
}
