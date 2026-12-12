# CloudPilot AI Assistant

The dashboard assistant uses the existing Persona React SDK and streaming runtime. Each request rechecks the signed CloudPilot session, its active workspace, and current membership. Selecting a deployment also requires its parent project in that workspace. Conversations are persisted by Persona under an external identity derived from both the CloudPilot user and workspace. Existing user-only conversations stay outside this namespace.

## Local development preview

From the repository root, run `npm ci` and `npm run dev -w web`. Open `/assistant-preview` on the local Next.js origin. The page uses sample evidence and a simulated stream, and is available only with the development server. It requires no Docker, PostgreSQL, Redis, AWS, or Persona connection. The dashboard still uses normal CloudPilot authentication.

## Production activation (Phase 6.1)

Both dashboard and public assistants are disabled by default.

Production activation follows the coordinated release procedure. [Persona Dashboard and Persona Public activation](production-persona-activation.md)

Production activation requires:

- An immutable, signed CloudPilot console release.
- A signed Persona approval bound to the exact release ID and manifest digest.
- A reviewed Persona project agent with an exact production version.
- Dashboard agents must use private or unlisted visibility; public listing is refused.
- Public homepage agents may use private, unlisted or explicitly approved public visibility.
- Unlisted agents stay reachable by ID for the server-held invocation credential while remaining excluded from Persona's public discovery; all guest and workspace access still flows through the CloudPilot gateway.
- Public agents must contain only public product information and must not receive private workspace evidence.
- Direct Persona access to a public agent is outside CloudPilot gateway rate limits.
- The review script accepts an optional audience argument (`dashboard` or `public`); it defaults to `dashboard`.
- Review references are audience-prefixed by the review script and validated by both release verifiers.
- A dedicated invocation-only credential.
- No hosted tools, integrations, connectors, memory, sandbox or frontend tools.
- Separate agents, credentials and review references for dashboard and public audiences. Any shared Persona project requires explicit review of the project-scoped trust boundary.
- Root-owned protected policy and credential files.
- Explicit operator approval before activation.

The legacy PERSONA_ASSISTANT_READ_ONLY environment flag is not an activation mechanism.

The activation toolkit verifies the running web release and signed policy before publishing an audience-specific receipt. The gateway checks this receipt on each request.

## Public assistant isolation

Public chat requires a separately reviewed agent, signed guest sessions and dedicated Redis access.

Redis permissions must be restricted to the public assistant key namespace and required commands. Redis ACL isolation must be verified before public activation.

The dedicated Redis account must:

- Use a non-default username and password.
- Access only `cloudpilot:persona:public:*` keys.
- Use database zero.
- Permit only required connection, thread storage and rate-limiting commands.
- Deny deployment queue access and unrelated key namespaces.
- Deny administrative, destructive and broad enumeration commands.

An authorized Redis administrator must inspect the complete account policy, including ACL selectors, and verify permissions using ACL DRYRUN before activation. Never grant administrative permissions to the Persona application account.

Do not execute destructive commands against production Redis to test permissions. Repeat the review whenever the Redis endpoint, credentials or ACL policy changes.

Public rate limiting uses atomic Redis operations. Storage failures deny requests rather than bypassing limits.

## Redis activation verifier

Public activation requires Redis 7 or later and a compatible redis-cli.

The root-owned activation secrets directory must contain public.redis
and public.redis-admin, both with mode 0600.

The verifier currently supports numeric loopback Redis endpoints only.
Both credentials must target the same endpoint using separate usernames.

The administrator credential is never installed into the web runtime.
Verification uses authentication, ACL GETUSER and ACL DRYRUN without
modifying Redis data or configuration.

Disable public activation before changing Redis credentials or ACL rules.
Repeat verification before reactivation. Activation-time verification
does not continuously detect subsequent ACL changes.

## Rollback

Use the approved release toolkit to disable the selected audience.

Disabling removes its activation receipt and blocks new requests without restarting CloudPilot services.

Already running requests may continue until completion or their request deadline. Credential revocation is a separate operator action.

Do not modify signed release artifacts, database state, deployment admission or workload routing to activate Persona.

Production activation remains prohibited until the release rehearsal and live agent review succeed.

## Live dashboard verification

Verify API_INTERNAL_URL points to the approved internal CloudPilot API.

Before enabling the dashboard assistant for normal use, verify authenticated access, workspace membership enforcement, cross-workspace thread rejection and authorized deployment evidence using controlled test accounts.

Local mocked tests do not replace live isolation verification.

## Evidence and limits

Every Dashboard chat turn rechecks the authenticated session and active workspace. With no project selected, the API uses the workspace's latest deployment and supplies links for up to 12 recent projects. With a project selected, it includes up to six of its deployments. An explicit deployment selection takes precedence. The Dashboard can use lifecycle and health states, failure codes, restart data, recent recovery attempts, workspace alert summaries, and current CPU and memory observations when available. Deployment metric reads use the same authenticated monitoring endpoints as the Dashboard.

For the selected or most recent deployment, the API samples up to 40 build log entries and 40 runtime log entries from the corresponding build and runtime attempts. It reads at most 768 characters per entry and supplies fixed signal counts and a Dashboard log link. Repository files, raw log lines, project names, and environment values stay outside model context. The assistant distinguishes recorded evidence from suggested diagnostics and presents commands as text. Public chat receives only approved public product context.

The gateway applies a 96 KB request ceiling, a 12-message transcript window with 4,000 characters per message and 24,000 total, a 60-second request deadline, and 30 authorized requests per minute per user/workspace per process. The process-local limit is independent on each replica. Redaction of pasted questions and titles covers recognizable credentials. Operators should keep proprietary secrets out of prompts and review Persona retention requirements. History search operates on the loaded conversation page. The selector offers the most recent 25 deployments for the selected project.

## Verification

Run `npm test -w @cloudpilot/api` for API evidence and HTTP authorization tests, `npm run test:assistant -w web` for gateway allowlist/redaction/rate/deadline/stream tests, and `npm run typecheck -w @cloudpilot/api` plus `npm run typecheck -w web` for TypeScript validation. CI runs both test commands and the production frontend build.


### Restricted DeepAgents compatibility

The public and dashboard agents may share a Persona project as an
explicitly accepted trust boundary. Agent IDs, invocation credentials
and audience-bound approval references must remain distinct.

DeepAgents chat snapshots may include empty harness configuration,
known voice metadata with telephony disabled, and recognized file
operation approval settings. An omitted legacy `webSearchEnabled` is accepted
for DeepAgents only when `builtinTools` is explicitly present and empty.
Persona documents this list as the replacement for the legacy flag.
Any explicit legacy value other than `false` fails review.

This is a restricted chat configuration, not proof of a completely
tool-free runtime. Persona-managed internal tools and persistence
remain provider-side trust assumptions. Project-scoped credentials
do not provide independent agent-level credential isolation.

External tool attachments, enabled sandbox, memory, frontend tools,
image input and explicit web search remain prohibited by the review
validator. Production activation still requires signed approvals.
