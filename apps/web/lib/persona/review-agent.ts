import { createHash } from "node:crypto";
import { approvedBaseUrl, type AgentApproval, type Audience } from "./release-policy";

const disabled = ["sandboxEnabled", "frontendToolsEnabled", "webSearchEnabled", "memoryEnabled", "imageInputEnabled"];
const attachments = ["builtinTools", "skills", "mcps", "restApiTools", "restApiToolSources", "rcpSources",
  "knowledgeBases", "storeMounts", "tools", "subagents", "integrations", "connectors"];
const reviewedFields = new Set([
  ...disabled, ...attachments, "interruptOn", "agentType", "name", "description",
  "systemPrompt", "providerId", "modelName",
]);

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
export type CredentialReview = { credentialId: string; projectId: string; scopes: string[] };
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
  const visibilityAllowed = agent.visibility === "private" ||
    (audience === "public" && agent.visibility === "public");

  if (!approvedBaseUrl(expected.baseUrl) || agent._id !== expected.agentId ||
      !visibilityAllowed || agent.ownerType !== "Project" || agent.isActive !== true ||
      agent.domain !== expected.projectId || !production || production.environment !== "production" ||
      [version, production].some(record => record.agentId !== expected.agentId || record.version !== expected.version) ||
      version.id !== expected.versionId || production.versionId !== expected.versionId) {
    throw new Error("Persona production version differs from the review");
  }
  if (credential.credentialId !== expected.credentialId || credential.projectId !== expected.projectId ||
      !Array.isArray(credential.scopes) || credential.scopes.length !== 1 || credential.scopes[0] !== "agent:invoke" ||
      principal.credentialId !== expected.credentialId || principal.principalType !== "ProjectRuntime" ||
      principal.domain !== expected.projectId || auditPrincipal.domain !== expected.projectId ||
      auditPrincipal.principalType !== "ProjectMachine" || auditPrincipal.credentialId === expected.credentialId) {
    throw new Error("Persona invocation credential is outside the approved scope");
  }
  const snapshot = version.snapshot;
  if (!snapshot || snapshot.agentType !== "chat" ||
      disabled.some(key => snapshot[key] !== false) ||
      attachments.some(key => key in snapshot && (!Array.isArray(snapshot[key]) || snapshot[key].length !== 0)) ||
      ("interruptOn" in snapshot && (!snapshot.interruptOn || typeof snapshot.interruptOn !== "object" || Array.isArray(snapshot.interruptOn) ||
        Object.keys(snapshot.interruptOn).length !== 0)) ||
      Object.keys(snapshot).some(key => !reviewedFields.has(key))) {
    throw new Error("Persona snapshot is not a verified tool-free chat agent");
  }
  return { ...expected, reviewReference: `${audience}.${expected.reviewReference}`, snapshotSha256: createHash("sha256").update(canonical(snapshot)).digest("hex") };
}
