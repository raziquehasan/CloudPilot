const signals = {
  dependency_resolution: /cannot find module|module not found|npm err!.*(?:resolve|peer)|could not resolve dependency/i,
  docker_build: /dockerfile|failed to solve|buildkit/i,
  resource_exhaustion: /out of memory|oomkilled|no space left|heap limit/i,
  port_binding: /address already in use|eaddrinuse|port is already allocated/i,
  health_timeout: /health.?check.*(?:failed|timeout)|readiness.*(?:failed|timeout)|deadline exceeded/i,
  network_connectivity: /econnrefused|enotfound|econnreset|connection refused|dns lookup/i,
  access_denied: /permission denied|access denied|unauthorized|authentication failed/i,
  configuration_missing: /missing required|not configured|required environment variable/i,
  process_exit: /exit (?:status|code)|process exited|sigterm|sigkill/i,
};

export function summarizeAssistantLogs(lines: readonly { message: string }[]) {
  const counts: Partial<Record<keyof typeof signals, number>> = {};
  for (const { message } of lines.slice(0, 40)) {
    for (const key of Object.keys(signals) as (keyof typeof signals)[]) {
      if (signals[key].test(message.slice(0, 768))) counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return { linesExamined: Math.min(lines.length, 40), signals: counts };
}
