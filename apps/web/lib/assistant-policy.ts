import { createHash } from "node:crypto";

export const workspaceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const remoteId = /^[A-Za-z0-9_-]{1,128}$/;

export function assistantExternalIdentity(userId: string, workspaceId: string) {
  return `cloudpilot-${createHash("sha256").update(`${userId}:${workspaceId}`).digest("hex")}`;
}

export function assistantPreviewEnabled(nodeEnv = process.env.NODE_ENV) {
  return nodeEnv === "development";
}

export function allowedAssistantPath(method: string, parts: string[]) {
  if (parts.length === 1) {
    return (parts[0] === "threads" && ["GET", "POST"].includes(method)) ||
      (parts[0] === "agents" && method === "GET") || (parts[0] === "chat" && method === "POST");
  }
  if (!parts[1] || !remoteId.test(parts[1])) return false;
  if (parts[0] === "threads") {
    return (parts.length === 2 && ["GET", "PATCH", "DELETE"].includes(method)) ||
      (parts.length === 3 && parts[2] === "messages" && method === "GET");
  }
  return parts.length === 3 && parts[0] === "chat" &&
    parts[2] === "cancel" && method === "POST";
}

export function redactAssistantText(input: string) {
  return input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key redacted]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]")
    .replace(/\bAIza[\w-]{30,}\b|\bxox[baprs]-[\w-]{10,}\b/g, "[redacted]")
    .replace(/\bpk_(?:live|test)_[\w-]+\.sk_(?:live|test)_[\w-]+\b/g, "[redacted]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+:[^\s/@]+@/gi, "[connection credentials redacted]@")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/(\b[\w.-]*(?:password|passwd|secret|token|api[_-]?key|credential|authorization)[\w.-]*\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1[redacted]");
}

const ASSISTANT_INTENTS = new Set([
  "overview", "projects", "deployments", "deployment", "build", "runtime",
  "logs", "monitoring", "networking", "configuration", "recovery",
  "alerts", "github", "infrastructure",
]);

const DEPLOYMENT_STATUSES = new Set([
  "QUEUED", "PENDING", "PREPARING", "SOURCE_PREPARED", "CLONING", "BUILDING",
  "BUILD_SUCCEEDED", "DEPLOYING", "HEALTH_CHECKING", "RUNNING", "SUCCEEDED",
  "FAILED", "CANCELLING", "CANCELLED", "STOPPED", "ROLLED_BACK",
]);

export function assistantTurn(body: Record<string, unknown>, workspaceId: string) {
  if (!Array.isArray(body.messages) || !body.messages.length || body.resume !== undefined) return null;
  if (typeof body.threadId !== "string" || !remoteId.test(body.threadId)) return null;
  const messages = body.messages.slice(-12).map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const message = item as Record<string, unknown>;
    if ((message.role !== "user" && message.role !== "assistant") || typeof message.content !== "string") return null;
    return { role: message.role, content: redactAssistantText(message.content).slice(0, 4000) };
  });
  if (messages.some(item => item === null) || messages.at(-1)?.role !== "user" ||
      !messages.at(-1)?.content.trim() ||
      messages.reduce((total, item) => total + (item?.content.length ?? 0), 0) > 24_000) return null;
  const context = body.context;
  if (context !== undefined && (!context || typeof context !== "object" || Array.isArray(context))) return null;
  const {
    workspaceId: expected, projectId, deploymentId, includeInfrastructure,
    intent, deploymentStatus, deploymentsPage,
  } = (context ?? {}) as Record<string, unknown>;
  if (expected !== undefined && expected !== workspaceId) return null;
  if (projectId !== undefined && (typeof projectId !== "string" || !workspaceIdPattern.test(projectId))) return null;
  if (deploymentId !== undefined && (!projectId || typeof deploymentId !== "string" || !workspaceIdPattern.test(deploymentId))) return null;
  if (includeInfrastructure !== undefined && typeof includeInfrastructure !== "boolean") return null;
  if (intent !== undefined && (typeof intent !== "string" || !ASSISTANT_INTENTS.has(intent))) return null;
  if (deploymentStatus !== undefined &&
      (typeof deploymentStatus !== "string" || !DEPLOYMENT_STATUSES.has(deploymentStatus))) return null;
  if (deploymentsPage !== undefined &&
      (typeof deploymentsPage !== "number" || !Number.isInteger(deploymentsPage) ||
       deploymentsPage < 1 || deploymentsPage > 20)) return null;
  return {
    messages, threadId: body.threadId, projectId, deploymentId, includeInfrastructure,
    intent: intent as string | undefined,
    deploymentStatus: deploymentStatus as string | undefined,
    deploymentsPage: deploymentsPage as number | undefined,
  };
}
