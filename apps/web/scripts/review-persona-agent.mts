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
  if (!approvedBaseUrl(baseUrl) || auditor.startsWith(credentialId + ".") ||
      !invocation.startsWith(credentialId + ".")) throw new Error("Invalid review credentials");
  const credential = JSON.parse(await readFile(scopeFile, "utf8"));
  const transport = {
    baseUrl,
    fetch: ((input, init) => fetch(input, {
      ...init, redirect: "error", signal: AbortSignal.timeout(10000),
    })) satisfies typeof fetch,
  };
  const client = new PersonaClient({ ...transport, credential: auditor });
  const runtime = new PersonaClient({
    ...transport, credential: invocation, externalUserId: "cloudpilot-persona-credential-review",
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
