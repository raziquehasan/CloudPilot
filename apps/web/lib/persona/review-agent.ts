import { createHash } from "node:crypto";
import { approvedBaseUrl, type AgentApproval, type Audience } from "./release-policy";

const disabled = ["sandboxEnabled", "frontendToolsEnabled", "webSearchEnabled", "memoryEnabled", "imageInputEnabled"];
const attachments = ["builtinTools", "skills", "mcps", "restApiTools", "restApiToolSources", "rcpSources",
  "knowledgeBases", "storeMounts", "tools", "subagents", "integrations", "connectors"];
const reviewedFields = new Set([
  ...disabled, ...attachments, "interruptOn", "agentType", "name", "description",
  "systemPrompt", "providerId", "modelName", "harness", "harnessConfig", "voiceConfig",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function restrictedChatConfiguration(snapshot: Record<string, unknown>): boolean {
  const deepAgents = snapshot.harness === "deepagents";

  if ("harness" in snapshot && !deepAgents) return false;

  if ("harnessConfig" in snapshot &&
      (!deepAgents || (snapshot.harnessConfig != null && (!isRecord(snapshot.harnessConfig) || Object.keys(snapshot.harnessConfig).length !== 0)))) return false;

  if ("voiceConfig" in snapshot) {
    if (!deepAgents || !isRecord(snapshot.voiceConfig)) return false;
    const voiceFields = new Set([
      "engine", "voiceModel", "voiceName", "temperature",
      "turnDetection", "modalities", "telephonyEnabled",
    ]);
    if (Object.keys(snapshot.voiceConfig).some(key => !voiceFields.has(key))) return false;
    if (snapshot.voiceConfig.telephonyEnabled !== undefined &&
        snapshot.voiceConfig.telephonyEnabled !== false) return false;
  }

  if ("interruptOn" in snapshot) {
    if (!isRecord(snapshot.interruptOn)) return false;
    const allowed = new Set(["delete_file", "edit_file", "write_file"]);
    if (Object.entries(snapshot.interruptOn).some(
      ([key, value]) => !deepAgents || !allowed.has(key) || typeof value !== "boolean"
    )) return false;
  }

  // Persona replaced the legacy web-search flag with the opt-in builtinTools
  // list. A DeepAgents snapshot that omits the flag must attest an empty list.
  return disabled.every(key => snapshot[key] === false ||
    (deepAgents && key === "webSearchEnabled" && !Object.hasOwn(snapshot, key) &&
      Object.hasOwn(snapshot, "builtinTools") && Array.isArray(snapshot.builtinTools) &&
      snapshot.builtinTools.length === 0));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, field]) => JSON.stringify(key) + ":" + canonical(field)).join(",") + "}";
  }
  return JSON.stringify(value);
}

type VersionReview = {
  id: string;
  agentId: string;
  version: number;
  snapshot: Record<string, unknown>;
};
type ProductionDeployment = { agentId: string; environment: string; version: number; versionId: string };
export type CredentialReview = { credentialId: string; internalCredentialId: string; projectId: string; scopes: string[] };
type ReviewedAgent = { _id: string; domain: string; visibility: string; ownerType: string; isActive: boolean };
type RuntimePrincipal = { domain: string; credentialId: string; principalType: string };

export function reviewPersonaAgent(
  expected: Pick<AgentApproval, "agentId" | "version" | "versionId" | "projectId" | "credentialId" | "baseUrl" | "reviewReference">,
  agent: ReviewedAgent, version: VersionReview, production: ProductionDeployment | null,
  credential: CredentialReview, principal: RuntimePrincipal, auditPrincipal: RuntimePrincipal,
  audience: Audience = "dashboard",
): AgentApproval {
  if (audience !== "dashboard" && audience !== "public") {
    throw new Error("Invalid Persona review audience");
  }
  // Unlisted agents stay reachable by ID for the server-held invocation
  // credential while remaining excluded from Persona's public discovery.
  // Dashboard agents must never be publicly listed; the public agent may be
  // explicitly approved as public, private or unlisted.
  const allowedVisibility = audience === "dashboard"
    ? ["private", "unlisted"]
    : ["private", "unlisted", "public"];

  if (!approvedBaseUrl(expected.baseUrl) || agent._id !== expected.agentId ||
      !allowedVisibility.includes(agent.visibility) || agent.ownerType !== "Project" || agent.isActive !== true ||
      agent.domain !== expected.projectId || !production || production.environment !== "production" ||
      [version, production].some(record => record.agentId !== expected.agentId || record.version !== expected.version) ||
      version.id !== expected.versionId || production.versionId !== expected.versionId) {
    throw new Error("Persona production version differs from the review");
  }
  if (credential.credentialId !== expected.credentialId || credential.projectId !== expected.projectId ||
      !Array.isArray(credential.scopes) || credential.scopes.length !== 1 || credential.scopes[0] !== "agent:invoke" ||
      typeof credential.internalCredentialId !== "string" || !credential.internalCredentialId || principal.credentialId !== credential.internalCredentialId || principal.principalType !== "ProjectRuntime" ||
      principal.domain !== expected.projectId || auditPrincipal.domain !== expected.projectId ||
      auditPrincipal.principalType !== "ProjectMachine" || typeof auditPrincipal.credentialId !== "string" ||
      !auditPrincipal.credentialId.trim() || auditPrincipal.credentialId === credential.internalCredentialId) {
    throw new Error("Persona invocation credential is outside the approved scope");
  }
  const snapshot = version.snapshot;
  if (!snapshot || snapshot.agentType !== "chat" ||
      !restrictedChatConfiguration(snapshot) ||
      attachments.some(key => key in snapshot && (!Array.isArray(snapshot[key]) || snapshot[key].length !== 0)) ||
      Object.keys(snapshot).some(key => !reviewedFields.has(key))) {
    throw new Error("Persona snapshot is outside the restricted chat configuration");
  }
  return { ...expected, reviewReference: `${audience}.${expected.reviewReference}`, snapshotSha256: createHash("sha256").update(canonical(snapshot)).digest("hex") };
}
