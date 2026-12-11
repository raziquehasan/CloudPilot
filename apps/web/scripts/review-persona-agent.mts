import { readFile } from "node:fs/promises";
import { ForbiddenScopeError, PersonaClient } from "@personaai/sdk";
import { approvedBaseUrl } from "../lib/persona/release-policy";
import { reviewPersonaAgent } from "../lib/persona/review-agent";

async function main() {
  const [planFile, scopeFile, audience = "dashboard"] = process.argv.slice(2);
  if (audience !== "dashboard" && audience !== "public") throw new Error("Invalid audience");
  const auditor = process.env.PERSONA_REVIEW_CREDENTIAL;
  const invocation = process.env.PERSONA_INVOCATION_CREDENTIAL;
  if (![4, 5].includes(process.argv.length) || !auditor || !invocation) throw new Error("Missing review inputs");
  const { agentId, version, versionId, projectId, credentialId, baseUrl, reviewReference } =
    JSON.parse(await readFile(planFile, "utf8"));
  const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  const credentialFormat = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  if (typeof baseUrl !== "string" || !approvedBaseUrl(baseUrl) ||
      ![agentId, versionId, projectId, credentialId].every(value => typeof value === "string" && identifier.test(value)) ||
      !Number.isSafeInteger(version) || version < 1 ||
      typeof reviewReference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(reviewReference) ||
      `${audience}.${reviewReference}`.length > 128 ||
      !credentialFormat.test(auditor) || !credentialFormat.test(invocation) ||
      auditor.startsWith(credentialId + ".") || !invocation.startsWith(credentialId + ".")) {
    throw new Error("Invalid review inputs");
  }
  const credential = JSON.parse(await readFile(scopeFile, "utf8"));
  const origin = new URL(baseUrl).origin;
  const transport = {
    baseUrl,
    logLevel: "off" as const,
    maxRetries: 0,
    fetch: ((input, init) => {
      const request = new Request(input, init);
      if (request.method !== "GET" || new URL(request.url).origin !== origin) {
        throw new Error("Persona review requires the approved read-only API");
      }
      return fetch(request, { redirect: "error", signal: AbortSignal.timeout(10000) });
    }) satisfies typeof fetch,
  };
  const client = new PersonaClient({ ...transport, credential: auditor });
  const externalUserId = `cloudpilot-persona-${audience}-review`;
  const runtime = new PersonaClient({
    ...transport, credential: invocation, externalUserId,
  });
  const machine = new PersonaClient({ ...transport, credential: invocation });
  const versions = client.agents.versions;
  const [agent, snapshot, deployed, principal, auditPrincipal] = await Promise.all([
    client.agents.get(agentId), versions.get(agentId, version), versions.deployments(agentId),
    runtime.whoami(), client.whoami(),
    runtime.threads.list({ limit: 1 }),
    machine.agents.versions.get(agentId, version).then(
      () => { throw new Error("Invocation credential can inspect versions"); },
      err => { if (!(err instanceof ForbiddenScopeError)) throw err; },
    ),
  ]);
  if (principal.principalType !== "ProjectRuntime" || principal.externalUserId !== externalUserId) {
    throw new Error("Persona runtime did not bind the review identity");
  }
  const result = reviewPersonaAgent(
    { agentId, version, versionId, projectId, credentialId, baseUrl, reviewReference },
    agent, snapshot, deployed.environments.production, credential, principal, auditPrincipal, audience,
  );
  console.log(JSON.stringify(result, null, 2));
}

main().catch(() => {
  console.error("NO-GO [persona-agent-version-tools-or-credential-review]");
  process.exitCode = 1;
});
