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

export type AssistantSignal = keyof typeof signals;

export function summarizeAssistantLogs(lines: readonly { message: string }[]) {
  const counts: Partial<Record<AssistantSignal, number>> = {};
  for (const { message } of lines.slice(0, 40)) {
    for (const key of Object.keys(signals) as AssistantSignal[]) {
      if (signals[key].test(message.slice(0, 768))) counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return { linesExamined: Math.min(lines.length, 40), signals: counts };
}

// Defense-in-depth redaction applied before any retrieved content can
// reach the Persona trust boundary. Mirrors the web gateway policy so
// evidence is safe even if a caller forgets to sanitize.
export function sanitizeAssistantText(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key redacted]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]")
    .replace(/\bAIza[\w-]{30,}\b|\bxox[baprs]-[\w-]{10,}\b/g, "[redacted]")
    .replace(/\bpk_(?:live|test)_[\w-]+\.sk_(?:live|test)_[\w-]+\b/g, "[redacted]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+:[^\s/@]+@/gi, "[connection credentials redacted]@")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/(\b[\w.-]*(?:password|passwd|secret|token|api[_-]?key|credential|authorization)[\w.-]*\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1[redacted]");
}

export interface AssistantLogLine {
  message: string;
  stream?: string | null;
  level?: string | null;
  source?: string | null;
  at?: Date | string | null;
}

export interface AssistantLogExcerpt {
  at: string | null;
  source: string | null;
  stream: string | null;
  level: string | null;
  text: string;
}

const EXCERPT_LINE_LIMIT = 300;
const EXCERPT_COUNT_LIMIT = 30;
const SEVERITY_RANK: Record<string, number> = { ERROR: 3, WARN: 2, WARNING: 2, FATAL: 4 };

function excerptText(message: string): string {
  const flattened = message.replace(/\s+/g, " ").trim();
  return sanitizeAssistantText(flattened).slice(0, EXCERPT_LINE_LIMIT);
}

function excerptTimestamp(value: AssistantLogLine["at"]): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Bounded, sanitized log excerpts for assistant evidence. Failure-related
 * lines (ERROR/WARN) are prioritized over the newest lines so a bounded
 * sample still surfaces the most relevant troubleshooting evidence. The
 * returned `signals` keep the previous count-only behavior for callers
 * that only need classification.
 */
export function extractAssistantLogExcerpts(
  lines: readonly AssistantLogLine[],
  limit = EXCERPT_COUNT_LIMIT,
): { excerpts: AssistantLogExcerpt[]; signals: Partial<Record<AssistantSignal, number>>; truncated: boolean } {
  const bounded = lines.slice(0, 80);
  const ranked = bounded
    .map((line, index) => ({ line, index, rank: SEVERITY_RANK[line.level ?? ""] ?? 0 }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .slice(0, Math.min(Math.max(limit, 1), EXCERPT_COUNT_LIMIT));
  const excerpts = ranked.map(({ line }) => ({
    at: excerptTimestamp(line.at),
    source: line.source ?? null,
    stream: line.stream ?? null,
    level: line.level ?? null,
    text: excerptText(line.message),
  }));
  return {
    excerpts,
    signals: summarizeAssistantLogs(bounded).signals,
    truncated: lines.length > bounded.length || bounded.length > ranked.length,
  };
}
