# CloudPilot AI Assistant

The dashboard assistant uses the existing Persona React SDK and streaming runtime. Each request rechecks the signed CloudPilot session, its active workspace, and current membership. Selecting a deployment also requires its parent project in that workspace. Conversations are persisted by Persona under an external identity derived from both the CloudPilot user and workspace. Existing user-only conversations stay outside this namespace.

## Local development preview

From the repository root, run `npm ci` and `npm run dev -w web`. Open `/assistant-preview` on the local Next.js origin. The page uses sample evidence and a simulated stream, and is available only with the development server. It requires no Docker, PostgreSQL, Redis, AWS, or Persona connection. The dashboard still uses normal CloudPilot authentication.

## Authenticated environment prerequisites

- Set `PERSONA_BASE_URL` and `PERSONA_CREDENTIAL` as server-only configuration. Use a dedicated Persona production agent with every hosted tool, integration, shell, write action, and external connector disabled. Use a credential scoped to the assistant's Persona environment where supported.
- Set the server-only `PERSONA_ASSISTANT_AGENT_ID` to that dedicated agent. The gateway ignores client agent/provider/tool configuration and always reconstructs the outbound body with this server-selected ID. If a client build sets `NEXT_PUBLIC_PERSONA_AGENT_ID`, align it with the dedicated agent; the public guest agent must use a different ID. Set `PERSONA_ASSISTANT_READ_ONLY=true` only after reviewing the dedicated agent's published configuration.
- Set `API_INTERNAL_URL` to the trusted CloudPilot API origin. Existing authorized infrastructure inventory must be available for the optional health summary. The assistant works with project evidence when that inventory is disabled, unavailable, or outside the member's role.
- **Deployment proof obligation:** the gateway cannot inspect or enforce hosted Persona tool configuration. An authorized operator must verify the published agent has no tools, integrations, shell, write action, or external connector before setting the server-side enable flag. The API allowlist rejects unsupported routes (including resume), and the chat body is rebuilt from bounded messages, the server-selected agent, and server-authorized evidence; this is not a substitute for verifying the hosted agent.
- Verify with two sandbox workspace memberships and a dedicated Persona sandbox before enabling the feature. Confirm list, direct thread lookup, messages, rename, delete, and chat reject a foreign thread ID across both users and workspaces. Confirm revoked and switched sessions fail and that the published agent cannot perform writes. An absent provider configuration keeps the authenticated assistant unavailable. No live Persona or AWS calls are made by the automated tests.

## Evidence and limits

Deployment evidence contains lifecycle status, failure code, build status, runtime status, restart/exit data, and selected build configuration. With a selected deployment, the API examines up to 40 build and 40 runtime log entries, up to 768 characters per entry. Only fixed signal counts leave the API. Repository files, free-form log lines, environment values and resource identifiers stay outside model context. Infrastructure health uses authorized compute and alarm summaries where configured. The assistant distinguishes observations from suggested diagnostics and presents commands as text.

The gateway applies a 96 KB request ceiling, a 12-message transcript window with 4,000 characters per message, a 60-second request deadline, and 30 authorized requests per minute per user/workspace per process. The process-local limit is independent on each replica. Redaction of pasted questions and titles covers recognizable credentials. Operators should keep proprietary secrets out of prompts and review Persona retention requirements. History search operates on the loaded conversation page. The selector offers the most recent 25 deployments for the selected project.

## Verification

Run `npm test -w @cloudpilot/api` for API evidence and HTTP authorization tests, `npm run test:assistant -w web` for gateway allowlist/redaction/rate/deadline/stream tests, and `npm run typecheck -w @cloudpilot/api` plus `npm run typecheck -w web` for TypeScript validation. CI runs both test commands and the production frontend build.
