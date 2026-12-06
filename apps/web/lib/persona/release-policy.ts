import { createHash, verify } from "node:crypto";
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type AgentApproval = {
  agentId: string;
  version: number;
  versionId: string;
  projectId: string;
  credentialId: string;
  snapshotSha256: string;
  baseUrl: string;
  reviewReference: string;
};

export type PersonaApproval = {
  format: "phase6.1-persona-v1";
  releaseId: string;
  manifestSha256: string;
  dashboard: AgentApproval | null;
  public: AgentApproval | null;
};

export type Audience = "dashboard" | "public";
export type ApprovedPersona = AgentApproval & { credential: string };
export type ApprovedPublicPersona = ApprovedPersona & { sessionSecret: string; redisUrl: string };
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
const reference = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const release = /^[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*$/;

export function approvedRedisUrl(value: string) {
  try {
    const url = new URL(value);

    return ["redis:", "rediss:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      /^[A-Za-z0-9_-]{1,64}$/.test(url.username) &&
      url.username.toLowerCase() !== "default" &&
      Boolean(url.password) &&
      ["", "/", "/0"].includes(url.pathname) &&
      !url.search &&
      !url.hash &&
      !value.includes("?") &&
      !value.includes("#") &&
      (url.protocol === "rediss:" ||
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  } catch {
    return false;
  }
}

export function approvedBaseUrl(value: string) {
  try {
    const url = new URL(value);
    return /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/.test(value) &&
      (value === url.origin || value === url.origin + "/");
  } catch {
    return false;
  }
}

export function parsePersonaApproval(bytes: Buffer): PersonaApproval {
  const policy = JSON.parse(bytes.toString("utf8")) as PersonaApproval;
  if (!policy || Object.keys(policy).sort().join(",") !== "dashboard,format,manifestSha256,public,releaseId" ||
      policy.format !== "phase6.1-persona-v1" || typeof policy.releaseId !== "string" || !release.test(policy.releaseId) ||
      typeof policy.manifestSha256 !== "string" || !digest.test(policy.manifestSha256) || !policy.dashboard && !policy.public) {
    throw new Error("Invalid Persona release approval");
  }
  for (const audience of ["dashboard", "public"] as const) {
    const agent = policy[audience];
    if (agent === null) continue;
    if (!agent || Object.keys(agent).sort().join(",") !==
        "agentId,baseUrl,credentialId,projectId,reviewReference,snapshotSha256,version,versionId" ||
        ![agent.agentId, agent.versionId, agent.projectId, agent.credentialId].every(id => typeof id === "string" && identifier.test(id)) ||
        !Number.isSafeInteger(agent.version) || agent.version < 1 ||
        typeof agent.snapshotSha256 !== "string" || !digest.test(agent.snapshotSha256) ||
        typeof agent.reviewReference !== "string" || !reference.test(agent.reviewReference) ||
        !agent.reviewReference.startsWith(audience + ".") ||
        agent.reviewReference.length <= audience.length + 1 ||
        typeof agent.baseUrl !== "string" || !approvedBaseUrl(agent.baseUrl)) {
      throw new Error("Invalid Persona agent approval");
    }
  }
  const { dashboard, public: guest } = policy;
  if (dashboard && guest && [dashboard.agentId === guest.agentId, dashboard.projectId === guest.projectId,
      dashboard.credentialId === guest.credentialId, dashboard.reviewReference === guest.reviewReference].some(Boolean)) {
    throw new Error("Persona approvals must use separate agents, projects, credentials and reviews");
  }
  return policy;
}

function protectedFile(path: string, limit: number, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & (secret ? 0o037 : 0o022)) ||
        stat.size <= 0 || stat.size > limit) throw new Error("Unsafe Persona approval file");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error("Persona approval file changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function protectedDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error("Unsafe Persona approval directory");
}

export function verifyPersonaApproval(raw: Buffer, signature: Buffer, publicKey: Buffer, pin: string, releaseId: string) {
  if (!digest.test(pin) || createHash("sha256").update(publicKey).digest("hex") !== pin ||
      !verify("sha256", raw, publicKey, signature)) throw new Error("Untrusted Persona approval");
  const policy = parsePersonaApproval(raw);
  if (policy.releaseId !== releaseId) throw new Error("Persona approval is for a different release");
  return policy;
}

export function approvedPersona(audience: "dashboard"): ApprovedPersona | null;
export function approvedPersona(audience: "public"): ApprovedPublicPersona | null;
export function approvedPersona(audience: Audience): ApprovedPersona | ApprovedPublicPersona | null {
  const releaseId = process.env.CLOUDPILOT_RELEASE_ID ?? "";
  if (process.platform !== "linux" || process.env.NODE_ENV !== "production" || !release.test(releaseId)) return null;
  const root = "/etc/cloudpilot/persona";
  const directory = join(root, releaseId);
  try {
    for (const path of ["/etc", "/etc/cloudpilot", root, directory]) protectedDirectory(path);
    const receipt = JSON.parse(protectedFile(join(directory, `${audience}.enabled`), 1024).toString("utf8"));
    const raw = protectedFile(join(directory, "policy.json"), 16384);
    if (receipt.audience !== audience || receipt.releaseId !== releaseId ||
        receipt.policySha256 !== createHash("sha256").update(raw).digest("hex")) return null;
    const policy = verifyPersonaApproval(
      raw, protectedFile(join(directory, "policy.sig"), 8192),
      protectedFile(join(directory, "signing.pub"), 8192), receipt.signerSha256, releaseId,
    );
    const agent = policy[audience];
    const secret = (name: string) => protectedFile(join(directory, name), 4096, true).toString("utf8").trim();
    const credential = secret(`${audience}.credential`);
    if (!agent || receipt.manifestSha256 !== policy.manifestSha256 || credential === process.env.PERSONA_CREDENTIAL ||
        !credential.startsWith(agent.credentialId + ".") || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(credential)) return null;
    if (audience === "dashboard") return { ...agent, credential };
    const sessionSecret = secret("public.session");
    const redisUrl = secret("public.redis");
    if (!/^[a-f0-9]{64}$/.test(sessionSecret) || !approvedRedisUrl(redisUrl)) return null;
    return { ...agent, credential, sessionSecret, redisUrl };
  } catch {
    return null;
  }
}
