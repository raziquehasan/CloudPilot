# CloudPilot

**AI-powered DevOps automation SaaS | GitHub to hosted applications**

[Website](https://getcloudpilot.in) · [Source](https://github.com/raziquehasan/CloudPilot) · [Issues](https://github.com/raziquehasan/CloudPilot/issues) · [License](LICENSE)

CloudPilot helps developers connect a GitHub repository, select an immutable source revision, build a container, deploy it to a controlled runtime, and inspect its health, logs and resource usage from one dashboard. It brings together deployment orchestration, infrastructure visibility and an AI assistant for understanding operational evidence. The product is intended for students, independent developers, small teams and engineers who want a simpler path from application code to an HTTPS endpoint.

Founded and developed by **Razique Hasan**. The long-term vision is a secure, observable and recoverable application-hosting platform with AI-assisted DevOps workflows. CloudPilot is under active development, preparing for a limited public beta and a college demonstration in January 2027.

> **Handoff snapshot — 22 December 2026.** Both production EC2 instances are intentionally stopped by the owner to preserve AWS promotional credits. The website, authenticated console and customer applications may be unavailable. Restart and production activation require explicit owner approval. This document was prepared from repository sources and GitHub metadata without contacting either production host.

## Table of contents

1. [START HERE — Context for a New ChatGPT / Codex Session](#start-here--context-for-a-new-chatgpt--codex-session)
2. [Technology stack](#technology-stack)
3. [Production architecture](#production-architecture)
4. [AWS infrastructure inventory](#aws-infrastructure-inventory)
5. [Domains and networking](#domains-and-networking)
6. [Nginx and signed console access](#nginx-and-signed-console-access)
7. [GitHub-to-production deployment pipeline](#github-to-production-deployment-pipeline)
8. [PostgreSQL, Redis and BullMQ](#postgresql-redis-and-bullmq)
9. [Monitoring, Prometheus and Grafana](#monitoring-prometheus-and-grafana)
10. [Persona AI assistant](#persona-ai-assistant)
11. [CI/CD and GitHub Actions](#cicd-and-github-actions)
12. [Production release and recovery architecture](#production-release-and-recovery-architecture)
13. [Operational command reference](#operational-command-reference)
14. [Production shutdown and January 2027 restart](#production-shutdown-and-january-2027-restart)
15. [Cost optimization](#cost-optimization)
16. [January 2027 college presentation](#january-2027-college-presentation)
17. [Known limitations and unfinished work](#known-limitations-and-unfinished-work)
18. [Repository structure and development guide](#repository-structure-and-development-guide)
19. [Troubleshooting and incident history](#troubleshooting-and-incident-history)
20. [Project timeline](#project-timeline)
21. [Contributing and credits](#contributing-and-credits)
22. [Instructions for Future ChatGPT / Codex / AI Engineering Sessions](#instructions-for-future-chatgpt--codex--ai-engineering-sessions)

## START HERE — Context for a New ChatGPT / Codex Session

CloudPilot originated as an engineering project to automate the repetitive, failure-prone steps between a GitHub commit and an application that a user can visit. It is an npm workspaces monorepo with a Next.js frontend, Express API, asynchronous worker, PostgreSQL state store, Redis-backed queues and a separately hosted isolated execution backend. Source retrieval, builds, deployment lifecycle, log streaming, health checks, recovery, customer hosting, monitoring, AWS inventory, signed release tooling and Persona assistants all have implementations in the repository.

**As of this handoff, the upstream baseline is commit [d5b498d](https://github.com/raziquehasan/CloudPilot/commit/d5b498d160c0dbb78b5ba6262c7e5dfda8a9698b) on protected main.** GitHub confirms the following engineering changes.

| Change | Repository state on 22 December 2026 |
| --- | --- |
| [PR #77](https://github.com/raziquehasan/CloudPilot/pull/77) — durable infrastructure boot recovery | Merged 19 December. Requires signed activation and qualified boot evidence. |
| [PR #78](https://github.com/raziquehasan/CloudPilot/pull/78) — avoid redundant migration grants when privileges already exist | Open. Review migration compatibility before depending on this fix. |
| [PR #79](https://github.com/raziquehasan/CloudPilot/pull/79) — signed Phase 6 recovery toolkit dependency closure | Open. Review toolkit verification and recovery rehearsal changes. |
| [PR #80](https://github.com/raziquehasan/CloudPilot/pull/80) — independently signed persistent console access modes | Merged 20 December. |
| [PR #81](https://github.com/raziquehasan/CloudPilot/pull/81) — exact-digest solo-owner release approval guidance | Merged 20 December, see release governance. |
| [PR #82](https://github.com/raziquehasan/CloudPilot/pull/82) — persistent production infrastructure monitoring and Redis ACL compatibility | Merged 20 December. |
| [PR #83](https://github.com/raziquehasan/CloudPilot/pull/83) — mandatory Persona gate, console reachability probe and platform API edge routing regression protection | Open at head [b3caae7](https://github.com/raziquehasan/CloudPilot/commit/b3caae78c4059d3bdc9e7c3b7ba3edc77efbe9eb). Review status and exact contents before depending on it. |

### Evidence and current operating status

| Capability | Repository implementation | Production evidence / next action |
| --- | --- | --- |
| Accounts, workspaces, projects and repository authorization | Implemented, including GitHub App installation checks and immutable commit resolution. | Owner reports console authentication and dashboard use before shutdown. Revalidate login, membership and GitHub authorization. |
| Build, isolated runtime, HTTPS routing and logs | Implemented, including generated build plans and preview/stable routes. | Existing portfolio deployment and resource graphs were reported. Fresh independent GitHub import, build, deploy and HTTPS verification are outstanding for the January demonstration. |
| Health, recovery and durable boot recovery | Implemented with distinct activation gates and lifecycle policies. | Confirm effective signed feature policy, shutdown evidence and eligibility after restart. |
| Platform and deployment monitoring | Implemented, with authenticated API queries, collectors and charts. | Owner reports six healthy Prometheus targets and successful API, Redis and deployment resource graph views. |
| Alerts | Workspace and operator scopes, incidents, rules and acknowledgment API/UI implemented. | Owner reports platform alert route was corrected. Prove authorized reads and actual incident evaluation after restart. |
| Persona | Separate public and authenticated assistants, signed audience policies. | Owner reports working public chat after remediation. Dashboard policy and both audiences require revalidation. |
| Signed releases and public access | Implemented with release verification, maintenance admission and independently signed access mode. | Exact active release, feature receipts, CDN contents and current signed access mode require inspection. |
| Production availability | Two EC2 host roles, owner-directed December shutdown. | Await owner approval for restart and a bounded verification window. |

**Last reported verified state — December 2026; requires revalidation after restart.** The observations above come from the owner's December release report. They describe historical behavior and do not establish the currently deployed commit, effective feature flags, current AWS inventory or whether every gate is active.

The January work should focus on startup recovery, exact release evidence, CDN and console routing, Persona policy, monitoring and a controlled real deployment. Preserve the two-host trust boundary, PostgreSQL authority, durable admission, scoped credentials, signed release identities, fail-closed routing and tenant authorization. Review current open PRs and existing runbooks before implementing new fixes. Owner approval is required for EC2 lifecycle changes, production access or deployment, DNS/CDN changes, migrations, credentials/trust changes, feature activation, rollback, paid resources and live customer workload operations.

Primary operating references are [Phase 6 EC2 release](docs/ec2-phase6-release-runbook.md), [workload release](docs/phase-6-workload-release.md), [boot recovery](docs/infrastructure-boot-recovery.md), [submission containment](docs/production-submission-containment.md) and [release approval governance](docs/release-approval-governance.md). Some historical runbooks describe earlier infrastructure or default-disabled behavior. Resolve discrepancies using the relevant commit, current source, signed release records and authorized live evidence.

## Technology stack

Versions below are declarations or pins from [package.json](package.json), workspace manifests, [Docker Compose](docker-compose.yml) and infrastructure files at the upstream baseline. Consult [package-lock.json](package-lock.json) for resolved versions and signed manifests for deployed versions.

| Layer | Technology and version | Purpose |
| --- | --- | --- |
| Web | Next.js 16.4.6, React 19.3.0, TypeScript 5, Tailwind CSS 4.3.3 | App Router UI, server-side routing, session-aware console and responsive styling. |
| UI | shadcn/ui, Radix UI ^1.8.1, Base UI ^1.9.0, Lucide React ^1.79.0, Recharts ^3.8.0 | Accessible UI primitives, dashboard components, icons and time-series charts. |
| Client data | TanStack Query ^5.108.4, Socket.IO client ^4.8.4 | Scoped caching, polling and log subscriptions. |
| Runtime | Node.js 22+ (worker requires 22.12+), npm 10+, TypeScript ^5.9.3 in backend packages | Shared runtime, typed contracts and monorepo dependency management. |
| API | Express ^5.3.0, Zod 4, Argon2, Helmet, Pino, Socket.IO | HTTP APIs, input validation, password hashing, session and role enforcement, structured logs and streaming. |
| Persistence | PostgreSQL 15 (local Compose), Prisma 7.10.1, PostgreSQL driver | Authoritative relational deployment state, schema migrations and transactions. |
| Jobs | Redis 7 (local Compose), BullMQ 6.7.9, ioredis 6.1.0 | Queue transport, coordination, bounded retries, worker heartbeats and log notifications. |
| Source integration | GitHub App, GitHub OAuth, Octokit | User sign-in, installation authorization and short-lived repository access. |
| Execution | Docker, Docker Compose, Docker BuildKit/Buildx, gVisor, CNI | Image construction, artifact identity, sandboxed runtime, networking and workload limits. Isolated infrastructure pins BuildKit v0.20.2, runsc 20251013.0 and CNI plugins v1.7.1. |
| Cloud | AWS EC2, EBS, IAM, S3, CloudFront, AWS SDK v3, Terraform | Compute, persistence, scoped cloud identities, static publication, read-only inventory and infrastructure definitions. |
| Edge | Nginx, DNS, HTTPS/TLS, ACME | Route console and workload hostnames, enforce public path policy and certificate handling. |
| Observability | Prometheus v3.13.5, custom collectors/exporters, Grafana 13.3.2 | Metric storage and querying, resource observations and operator dashboards. Grafana has historical primary validation with production EC2 availability unconfirmed. |
| AI | Persona runtime ^0.27.0, React SDK ^0.31.8, SDK ^0.32.0, adapters ^0.18.0 | Server-mediated streaming assistants scoped to audience and workspace evidence. |
| Delivery | GitHub Actions, Python, PowerShell, Bash, systemd | Build candidates, verify signatures, rehearse releases, control startup and perform approved recovery. |

## Production architecture

CloudPilot uses two AWS EC2 roles. The **control plane** owns platform identity, durable state, orchestration and user experience. The **isolated execution backend** performs resource-intensive and potentially untrusted workloads. The owner reports that both roles were provisioned before the December shutdown. This topology is also represented in [isolated execution documentation](docs/isolated-execution.md) and [AWS infrastructure](infrastructure/terraform/aws/README.md).

```mermaid
flowchart LR
    User["Developer or operator"] -->|HTTPS| Edge["Console Nginx edge"]
    User -->|Static CSS and JS| CDN["CloudFront"]
    CDN --> S3["S3 static assets"]
    GitHub["GitHub App and repositories"] <-->|Scoped source access| API
    subgraph CP["Control plane EC2"]
        Edge --> Web["Next.js web and Persona gateway"]
        Edge --> API["Express API"]
        API --> PG[("PostgreSQL")]
        API --> Q[("Redis and BullMQ")]
        Q --> Worker["Background worker"]
        Worker --> PG
        API --> Prom["Prometheus"]
        Collector["Control plane collector"] --> Prom
    end
    subgraph EX["Isolated execution EC2"]
        Executor["Authenticated execution backend"] --> Build["BuildKit and isolated build"]
        Executor --> Runtime["Managed gVisor runtime"]
        WorkEdge["Workload HTTPS edge"] --> Runtime
        Runtime --> Telemetry["Runtime observations"]
    end
    Worker <-->|Authenticated private transport| Executor
    Telemetry --> Collector
    Visitor["Application visitor"] -->|HTTPS| WorkEdge
    Web <-->|Scoped streaming| Persona["Persona AI"]
```

The diagram shows logical responsibilities and flows. Live bindings and service placement details must be established from approved runtime evidence.

### Control plane EC2

- Serves the Next.js console through Nginx and the Express API, including authentication, workspace membership, project management, GitHub integration, deployment requests, alerts and monitoring.
- Runs PostgreSQL, Redis and the BullMQ worker. The worker coordinates source preparation, admission, builds, runtime lifecycle, recovery and log/health processing.
- Hosts the control-plane monitoring collector and Prometheus query path. Supports the dedicated alerts service profile where approved.
- Mediates the public and workspace-aware Persona streams, safeguards credentials and validates release-bound policy.
- Owns signed application release staging, activation evidence, service readiness and recovery coordination.

### Isolated execution backend EC2

- Executes builds using a separately managed BuildKit and gVisor toolchain, bounded context and execution deadlines, isolated networking and approved build policies.
- Owns the verified image store and runtime lifecycle, managed customer containers, identity labels, resource quotas, health and telemetry.
- Accepts scoped authenticated execution requests from the worker. Build and runtime capabilities are independently checked; backend identity and image ownership must agree with authoritative control-plane records.
- Provides managed application routing and runtime endpoint observation. Docker daemon access is privileged infrastructure access and must remain outside application containers.

### Why two servers?

A repository build can consume CPU, memory, disk, network and time unpredictably. Separating workload execution protects the orchestration and database host from direct build resource contention, limits the blast radius of a workload failure, allows different compute sizing and constrains which services possess privileged execution access. The control plane can continue to reason about durable deployment state when the build backend is unavailable. The two roles also create separate infrastructure and capacity management concerns, including network reliability, compatibility of release identities, cross-host monitoring and additional compute/storage cost.

Physical separation is only one isolation layer. Strong multi-tenant security depends on verified gVisor execution, workload identity, restricted metadata and private-network access, capability drops, non-root runtime, egress policy, separate build/runtime credentials, quotas and route ownership. Shared Docker or a local development driver cannot establish that boundary. The security design and residual work are documented in [isolated execution](docs/isolated-execution.md), [customer deployment architecture](docs/customer-deployment.md) and [workload security](infrastructure/aws/workload-security/README.md).

## AWS infrastructure inventory

**Last reported verified state — December 2026; requires revalidation after restart.** The following inventory distinguishes source definitions from the owner-reported operational topology. No AWS account or live instance inventory was queried for this handoff.

| Component | Purpose and evidence |
| --- | --- |
| Control plane EC2 | One host role. Terraform defines an `m7i-flex.large` instance and 30 GiB root EBS volume. These are source settings, and actual current sizing and volume ownership require verification. |
| Execution EC2 | One host role in the reported production topology. Isolated Terraform module defaults to `t3.xlarge` and 100 GiB root EBS; deployed size and volume layout are unverified. |
| AWS region | `ap-southeast-2` (Sydney) is the region defined in both [AWS Terraform modules](infrastructure/terraform/aws). Confirm account/region before any owner-approved operations. |
| EBS | Persistent host, database, queue, release and workload storage. Verify volume attachment, retention, encryption, free space and approved snapshots/backups. A stopped instance retains only storage covered by its persistence configuration. |
| IAM | Least-privilege identities for cloud inventory and publishing; execution permissions and metadata access restricted. Source-defined policies are reviewed independently of effective live grants. |
| Network and security groups | Public TLS edge, approved management paths and private/scoped service communication. Keep PostgreSQL, Redis, metrics, Docker/BuildKit and execution dispatch off the public internet. Security-group and host-firewall enforcement require live verification. |
| Public addresses | Terraform includes opt-in Elastic IP support. Confirm actual association and DNS behavior after stop/start. |
| S3 | `cloudpilot-prod-static-assets` is the documented static asset bucket. Stores versioned landing/console publication assets. Bucket access, object integrity and publication must be verified by authorized tooling. |
| CloudFront | Distributes versioned frontend assets with an approved origin and cache behavior. Release asset manifest and CDN reachability determine whether browser assets load. |
| DNS and TLS | Maps console and workload hostnames to the appropriate edge and supports certificate validation/renewal. Terraform, Nginx and workload-hosting files describe intended configuration; DNS provider ownership and current records require verification. |
| Build and monitoring | Separate execution toolchain, control-plane collectors, persistent Prometheus configuration, optional Grafana provisioning. Audit the actual activated profiles after restart. |

The AWS account, domain registrations, resources, release approvals and billing are owner-controlled. The repository contains infrastructure-as-code definitions and read-only inventory integration ([AWS inventory foundation](docs/aws-inventory-foundation.md)). A Terraform definition does not prove it was applied. Record operational inventory in a restricted owner-approved context, avoiding publication of account/resource identifiers, internal hostnames, private addresses or access paths.

## Domains and networking

| Public surface | Role |
| --- | --- |
| [getcloudpilot.in](https://getcloudpilot.in) | Canonical CloudPilot SaaS entry point and branded landing page, login/signup and authenticated console. |
| `/login`, `/signup`, `/dashboard` | User authentication and session-aware app navigation. |
| `/api/v1` | Allowlisted versioned API operations through Nginx. |
| `https://<slug>.cpapps.xyz` | Documented workload hostname pattern for customer applications. The workload release manages preview and stable route identities. |
| Versioned CDN assets | Browser-loaded console and landing resources published to S3 and served through CloudFront. |

A single recognizable SaaS domain gives users a stable place for accounts, projects and operations. Customer deployments use a distinct registrable domain to protect the console's browser origin and session cookies. Workload routes must be owned by the relevant project, bind the verified runtime endpoint, match TLS certificate coverage, and reject unknown hosts. Custom application domains require ownership, certificate and routing checks before activation. See [customer deployment architecture](docs/customer-deployment.md) for the browser same-site limitation of sibling workload domains and public-suffix requirements.

The public landing workflow stages versioned assets, checks content/headers and validates the landing candidate before switching the served version. Console releases verify the corresponding asset manifest and published file contents. CloudFront can cache immutable versioned assets for efficient delivery. The canonical console uses direct HTTPS termination on Nginx under the documented access profile; any future proxy topology must receive its own trust and forwarding-header review.

DNS ownership and record changes are managed by the owner. Before restart, compare the approved DNS mapping, public address allocation and TLS certificate validity privately. See [public production](docs/public-production.md) and [Phase 6 workload release](docs/phase-6-workload-release.md).

## Nginx and signed console access

Nginx is the public edge for the SaaS console. It terminates TLS, routes dashboard and API requests to the appropriate service, enforces allowed methods and paths, rate limits traffic and establishes canonical forwarding headers. Workload ingress applies the separate host routing contract.

The console access configuration is independently signed and persistent across application releases.

| Access mode | Behavior |
| --- | --- |
| `CLOSED` | Public landing only. |
| `RESTRICTED` | Console accessible from an explicitly approved source-IP canary scope. |
| `PUBLIC` | Customer console reachable from any network with existing application-level authentication, authorization, rate limits and CSRF controls. |

A signed approval binds the reviewed access mode and configuration digest to trusted verification material. The installed access policy and Nginx configuration must match the approved evidence. Public mode controls ingress reachability. Maintenance admission, database fencing, backend dispatch and signed feature policies independently determine whether work may run.

```mermaid
flowchart TD
    B["Browser"] --> TLS["Nginx TLS edge"]
    TLS --> Mode{"Signed access mode and path"}
    Mode -->|Landing| Landing["Public page"]
    Mode -->|Login or signup allowed| Auth["Authentication service"]
    Auth --> Session["Host-only secure session"]
    Mode -->|Dashboard navigation| Check{"Session check"}
    Check -->|Valid| UI["Next.js dashboard"]
    Check -->|Unauthenticated| Login["Redirect to login"]
    Mode -->|Allowlisted API path| API["Express API"]
    API --> Grant{"Session, workspace or operator grant"}
    Grant -->|Approved| Read["Authorized data or operation"]
    Grant -->|Denied| Denied["401 or 403"]
    Mode -->|Unknown or internal path| Reject["Fail closed"]
    Session --> Check
```

The API checks roles and resource identity for every protected operation. State-changing calls also require applicable CSRF, idempotency and admission checks. Platform metrics and platform alerts require explicit operator authorization independent of workspace ownership. Socket upgrades and subscriptions revalidate applicable permissions. Public Persona guest requests have only their exact permitted endpoints and a dedicated cookie.

### December incidents and regression protection

| Reported incident | Cause and durable protection |
| --- | --- |
| Login returned HTTP 403 | Legacy console source-IP restrictions remained in effect. Signed persistent modes introduced by [PR #80](https://github.com/raziquehasan/CloudPilot/pull/80) make the intended ingress mode explicit and verifiable. |
| CSS and JavaScript returned HTTP 403 | Versioned console assets missing from CDN publication. Main's [release runbook](docs/ec2-phase6-release-runbook.md) already requires asset publication and digest validation. |
| Platform monitoring returned edge HTTP 404 | Main's public edge policy omitted platform monitoring endpoints. PR #83 adds explicit monitoring paths, retaining API operator checks. |
| Platform alerts returned edge HTTP 404 | Platform alert paths were also omitted. PR #83 adds a constrained alert allowlist with application authorization. |
| Persona displayed an unconfigured state | Signed audience policy, runtime configuration or receipt required coordinated validation. PR #83 adds a mandatory documented Persona policy gate before reopening deployment admission. |

The owner reports that the route and assistant issues were corrected in December. As of 22 December [PR #83](https://github.com/raziquehasan/CloudPilot/pull/83) is **open**. Its proposed release toolkit packages a mode-aware live console probe, checks login/signup reachability and protected routes, verifies live CDN assets and adds routing regression tests. Disposable rehearsal skips the live CDN publication check because its assets are temporary; the production probe retains that requirement. Main's public-mode policy historically rejects platform API paths at the edge. Confirm the chosen candidate and signed policy before expecting those paths to reach the API in public mode.

See [production console access](docs/production-console-access.md), [production console](docs/production-console.md) and [Nginx configuration](infrastructure/nginx).

## GitHub-to-production deployment pipeline

```mermaid
flowchart TD
    User["Authenticated workspace user"] --> Project["Project and GitHub App installation"]
    Project --> Ref["Authorized repository and branch"]
    Ref --> Commit["Resolve immutable commit"]
    Commit --> Accept["Explicit deploy request and admission"]
    Accept --> DB["Deployment row and transactional outbox"]
    DB --> Queue["BullMQ job and execution lease"]
    Queue --> Source["Bounded source retrieval and safe extraction"]
    Source --> Detect["Detect framework and validate build plan"]
    Detect --> Build["Isolated BuildKit and image verification"]
    Build --> Run["Verified isolated runtime startup"]
    Run --> Health["Readiness and health checks"]
    Health --> Route["Verified HTTPS route"]
    Route --> Observe["Logs, metrics and lifecycle management"]
    Source -->|Failure| Settle["Fenced failure settlement"]
    Build -->|Failure or cancel| Settle
    Run -->|Failure| Settle
    Health -->|Failure| Settle
    Observe -->|Authorized recovery or rollback| Run
```

1. Authenticate, select the active workspace and create or import a project. Repository import creates metadata; deployment is an explicit authorized operation.
2. Authorize the GitHub App installation and select the permitted repository and branch, or import a public GitHub source using the [public repository workflow](docs/public-git-repository-import.md). Revalidate source identity and access before resolving the selected ref to an immutable commit SHA.
3. Accept the deployment only if durable admission, worker capabilities and applicable feature policy permit it. Persist the accepted intent and outbox event atomically.
4. Workers retrieve the SHA-pinned archive with short-lived installation access for GitHub App projects or anonymous access for approved public sources. Restricted redirects, size budgets, archive entry validation and per-attempt source workspaces apply to both modes.
5. Detect the framework and select a reviewed Dockerfile or supported generated plan. Validate context, Dockerfile and build restrictions before submitting to the isolated executor.
6. BuildKit produces a verified image artifact. The isolated backend confirms image ownership and identity. Bounded build logs and metadata are persisted; failures and cancellations settle through fenced transitions.
7. Dispatch to the pinned execution backend if runtime admission permits. Verify image identity, runtime configuration, ownership, network and resource policy. Start the managed container and record observed readiness and its actual endpoint.
8. Verify the application route over HTTPS. Hosting logic manages preview and stable routes, with promotion/reconciliation based on verified endpoint identity and health.
9. Serve workspace-authorized logs, current metrics, health history and deployment status. Lifecycle operations, retries, rollback and recovery follow scoped authorization, durable intent and admission checks.

### Supported build detection

The [framework detector](apps/worker/src/detection/framework-detector.ts) and [build config generator](apps/worker/src/detection/build-config-generator.ts) support the following patterns.

| Repository type | Build strategy |
| --- | --- |
| Valid Dockerfile | Repository-defined build subject to policy and configured build context. |
| Static HTML, React and Vite | Generated static-serving plan when required entry/build output is detectable. |
| Next.js | Generated Node application plan or static output plan for supported static export. |
| Node.js and Express | Generated plan using detectable package manager and declared build/start configuration. |
| Python Flask and FastAPI | Generated plan for recognized requirements and detectable entry configuration. |

These are supported detection/generation paths. Monorepos, unusual entry points, external services, native dependencies, private registries, incompatible runtimes and unrecognized languages may require explicit configuration or an approved Dockerfile. The generated plan is a Dockerfile-based strategy. Hosting success depends on the application's dependency installation, expected listener, runtime resources, health and network policy. Automatic webhook deployment remains restricted/pending; any future activation requires raw-body signature verification, deduplication, repository/branch opt-in and the same durable admission path.

Further reading includes [secure source retrieval](docs/phase-5.3-source-retrieval.md), [build engine](docs/phase-5.4-docker-build-engine.md), [runtime engine](docs/phase-5.5-container-deployment-engine.md), [real-time logs](docs/phase-5.6-realtime-logs.md) and [workload release](docs/phase-6-workload-release.md).

## PostgreSQL, Redis and BullMQ

PostgreSQL is the authoritative source of truth. Prisma models and migrations define users, sessions, memberships, repository installations, projects, deployments, source preparations, builds, runtime instances, application routes, logs, health, recovery, alerts, maintenance admission and lifecycle intents.

The transactional outbox commits deployment state and the corresponding pending dispatch event in one database transaction. A publisher delivers pending events to BullMQ. If publication is interrupted, the durable event remains available for retry. Stable job identity, conditional transitions and idempotency handle repeat delivery. Redis provides queue state and ephemeral coordination; loss of a Redis job must be reconciled against the database rather than assigning deployment success based on the queue.

Workers use capabilities and heartbeats for readiness, leases for exclusive time-bounded execution, and fencing tokens to prevent stale workers from publishing conflicting state. Retries are bounded and classified; cancellations and failures settle through authorized state transitions and artifact cleanup. Recovery and explicit lifecycle actions use the same durable intent framework and admission protections.

The maintenance envelope includes ingress closure, a PostgreSQL submission fence, Redis ACL restrictions, queue/worker control and isolated dispatch closure. This protects against producers that might otherwise enqueue work during a release. It is especially important during migration, rollback and recovery.

Local Compose uses persistent named volumes. The production backup plan requires owner-verified database backups, EBS snapshot coverage where applicable, Redis persistence/ACL preservation, image registry and backend state, and release evidence. A backup is useful only when its scope and restore procedure are understood. Test consistency and restore on disposable infrastructure under approval.

Read [database](docs/database.md), [queue](docs/queue.md), [submission containment](docs/production-submission-containment.md) and [boot recovery](docs/infrastructure-boot-recovery.md). Safe database and queue diagnostics are below.

## Monitoring, Prometheus and Grafana

Monitoring separates the measurements collected from infrastructure, the authorized API query contract and dashboard presentation.

```mermaid
flowchart LR
    API["API metrics"] --> P["Prometheus"]
    Worker["Worker and queue metrics"] --> P
    PG["PostgreSQL collector"] --> P
    Redis["Redis collector"] --> P
    C["Verified container observations"] --> P
    P -->|Self scrape| P
    P --> Query["Authorized platform query API"]
    C --> D["Deployment resource API and bounded history"]
    Query --> UI["CloudPilot monitoring dashboard"]
    D --> UI
    P --> Eval["Alert evaluation scheduler"]
    Eval --> DB[("Alert rules, incidents and events")]
    DB --> Alert["Authorized alert API and dashboard"]
    P -.-> G["Provisioned Grafana operator dashboards"]
```

Prometheus configuration defines six logical scrape jobs (Prometheus itself, API, worker, containers, PostgreSQL and Redis). The persistent monitoring architecture includes separate collector components, canonical target management and independent availability/freshness observations. The API validates query ranges and metric identities. Tenant metrics require the authorized deployment and verified runtime identity. Platform metrics require a separate platform-operator grant. An ordinary workspace admin may receive HTTP 403 for platform resources.

| Metric area | Typical observation |
| --- | --- |
| API | Request rate, errors, latency and availability. |
| Worker and queues | Worker heartbeat/availability, job processing, queue depth, health/recovery activity. |
| PostgreSQL | Connection and database resource observations. |
| Redis | Clients, memory and queue-related observations. |
| Runtime | Running state, CPU, memory and resource identity/freshness. |
| Alerts | Scheduled rule evaluation, durable incident lifecycle and event history; workspace or explicit operator access. |

Platform charts on `/dashboard/monitoring` expose current observations and Prometheus range queries from 15 minutes up to seven days, subject to source retention and query limits. The deployment panel uses verified observations with distinct runtime identity segments. Its current resource history is process-local with five-, ten- and twenty-minute ranges at a documented ten-second cadence. Collector restart clears that history. Network receive/transmit rates remain unsupported in the documented UI contract. Missing and stale data produce gaps or explicit unavailable states. CPU may exceed 100% when expressed per logical core.

`/dashboard/alerts` presents scoped incident counts, filters, incident detail, event timelines and rules. Authorized acknowledgment is a state-changing audited API action. The distributed alert scheduler evaluates observed signals and persists rules, incidents and events. The presence of a chart or route does not establish that production evaluation is active.

**Last reported verified state — December 2026; requires revalidation after restart.** The owner reported 6/6 healthy Prometheus targets, corrected platform monitoring and alerts edge routing, and successful authenticated API Performance, Redis memory, deployment running-state and CPU graph views. Verify fresh scrape times, authorized responses and actual runtime identity before presenting graphs.

Grafana 13.3.2 has repository provisioning and seven dashboard definitions (platform overview, API, worker/queues, containers, PostgreSQL, Redis, health/recovery). [Phase 5.9.4](docs/phase-5.9.4-grafana-integration.md) records isolated and historical primary-environment validation. Its current deployment on the production EC2 host and current availability have not been independently established. Grafana is designed as a restricted operator service.

References are [monitoring configuration](infrastructure/monitoring/README.md), [production infrastructure monitoring](docs/production-infrastructure-monitoring.md), [monitoring dashboard](docs/phase-5.9.6-monitoring-dashboard.md) and [alerts dashboard](docs/phase-5.9.7-d-alerts-dashboard.md).

## Persona AI assistant

CloudPilot integrates Persona to help users understand deployment state, logs, health and platform capabilities through streaming chat. The gateway uses the Persona SDK and runtime. An authenticated assistant rechecks the CloudPilot session, active workspace and membership, validates selected project/deployment identity, and submits appropriately scoped evidence. Conversation identity is derived from user and workspace.

| Audience | Allowed context |
| --- | --- |
| Public homepage assistant | Guest session with public product information, exact permitted operations and guest limits. |
| Authenticated dashboard assistant | Authorized workspace and deployment evidence, with server-side membership and session checks for every request. |

Both audiences default to disabled. An approved runtime profile pins the agent/version and audience, reviewed visibility, invocation-only credentials and release identity. Privileged tools, hosted integrations, connectors and sandbox execution are prohibited in the reviewed assistant profile. Credentials stay server-side. The signed release and audience-specific enablement receipt bind the activation evidence to the exact release and policy, and the gateway verifies the receipt when serving requests.

The owner reported that an assistant previously appeared unconfigured and that public chat subsequently worked. Diagnose the signed policy, audience receipt, effective release and runtime health through the existing procedures. The December report requires revalidation on restart. Open PR #83 makes the Persona policy gate a mandatory documented prerequisite before reopening deployment admission, with no assumed activation from old environment flags.

References are [AI assistant](docs/ai-assistant.md) and [production Persona activation](docs/production-persona-activation.md). Contributor Raiyan Hasan built the assistant UI, including the floating assistant, dockable sidebar and dashboard AI view, using [Persona AI](https://persona.hasanraiyan.me).

## CI/CD and GitHub Actions

The GitHub Actions workflows define increasingly comprehensive validation of the platform and candidate releases.

| Workflow | Purpose |
| --- | --- |
| [CI](.github/workflows/ci.yml) | Backend API/worker/queue and frontend checks, isolated backend and image identity, console, deployment regression, release-pinned builds, evidence collection, containment and health-recovery validation. |
| [Full-stack release rehearsal](.github/workflows/release-rehearsal.yml) | Disposable release runner matrix for console and Phase 6/tunnel topologies, migrations, cutover, startup and Nginx failures, stopped worker, trust rotation and interrupted cutover. Exact console-package job is conditional. |
| [Isolated backend release candidate](.github/workflows/isolated-backend-release.yml) | Explicit dispatch to build and verify the backend release image candidate. |
| [Public release candidate](.github/workflows/public-release.yml) | Explicit dispatch for landing build and approved S3 publication workflow. |

Candidate release checks exercise actual runner/toolkit behavior, image provenance, signed-manifest verification, migration continuity, containment and rollback. Main includes the asset publication contract and signed console access policy. PR #83 proposes additional live console/access checks and mandatory Persona gate documentation, which remain subject to review.

The December release report identifies commit `b3caae7` and [run 50665564504](https://github.com/raziquehasan/CloudPilot/actions/runs/50665564504), describing 16/16 full-stack rehearsal jobs and successful CI. GitHub's job list for that historical run was inspected for this handoff and showed 17 successful actual-runner jobs and one skipped conditional exact-console-build job. The discrepancy is recorded so future sessions can distinguish the report's count from the job API. GitHub also confirms that the corresponding [CI run 50665564477](https://github.com/raziquehasan/CloudPilot/actions/runs/50665564477) succeeded for the same commit. Review current checks before any new release. PR success does not authorize a production operation.

## Production release and recovery architecture

CloudPilot's release strategy uses immutable commit SHAs, unique versioned release identities, signed manifests, artifact checksums, trusted public verification material and compatible isolated backend artifacts. The signed release verifier checks provenance, manifest/toolkit contents and configuration consistency. Exact approvals bind the reviewed candidate digest and operation to owner authorization. Trust rotation requires its own signed verification, controlled transaction and recovery path.

```mermaid
flowchart TD
    Commit["Reviewed immutable commit"] --> Build["CI candidate artifacts and rehearsal"]
    Build --> Review["Owner reviews exact artifact digest"]
    Review --> Sign["Signed release and approved policy"]
    Sign --> Stage["Verify and stage compatible artifacts"]
    Stage --> Seal["Seal deployment admission"]
    Seal --> Check["Backup, migration and preflight evidence"]
    Check --> Activate["Authorized release activation"]
    Activate --> Verify["Service health, access, CDN and feature checks"]
    Verify -->|Verified| Canary["Separately approved canary"]
    Canary -->|Passed and approved| Open["Reopen general admission"]
    Check -->|Failed| Recover["Keep sealed and review recovery"]
    Verify -->|Failed| Recover
    Canary -->|Failed| Recover
    Recover --> Recheck["Authorized rollback or resume with fresh evidence"]
    Recheck --> Verify
```

1. Review source, CI and release rehearsal. Build immutable, compatible artifacts and verify manifest checksums.
2. Obtain exact-digest authorization and trusted signing off-host. Stage verified release and toolkit, preserving reviewed operational overlays. Private signing and configuration material belongs in the approved controlled environment.
3. Capture approved prior-release and recovery evidence. Close all deployment producers using the existing maintenance barriers. Verify prerequisites, ownership and migration ledger continuity.
4. Activate only the verified candidate with the signed runner. Confirm service readiness, effective configuration, isolated backend identity and expected health.
5. Validate signed access mode, real console reachability, CDN assets, Persona audience receipts and required feature policy. Collect actual evidence.
6. Reopen only the approved canary scope after its gates pass. Observe end-to-end behavior and retained workload identity. General admission requires separate authorization.
7. On failure, preserve evidence and seal the affected producers. Use the signed recovery toolkit for an authorized rollback or resume. Recheck exact artifacts and current migration state; preserve retained images and routes.

| Release state | What the evidence establishes |
| --- | --- |
| Merged source | Reviewed code exists on the target branch. |
| Built artifact | A specific candidate was produced from the pinned source. |
| Signed artifact | Trusted approval verifies the specified candidate digest and provenance. |
| Activated production | The authorized hosts have switched to a verified release and matching policy. |
| User-visible verified | Actual authenticated interactions, assets, metrics and workload health were observed. |

These stages have independent evidence and timestamps. A prior signature does not prove service readiness after a reboot, and schema migration recovery must respect the signed migration ledger.

### Infrastructure boot recovery

Merged PR #77 introduces recovery for an authorized existing isolated container after a qualifying Docker shutdown and subsequent generation. Desired state is tracked independently from observed state. An explicit user stop disqualifies automatic boot recovery. Host boot identity, Docker invocation, the prior running cohort, exact container startup identity and shutdown timing must agree. The eligible container must still belong to the latest deployment attempt with verified image, network, sandbox settings, repository access and admission. Recovery issues a fenced durable boot intent with bounded retries, revalidates actual startup and readiness, and refreshes route evidence. Abrupt power loss, missing generation markers, unresolved intents and older interrupted applications require operator review. The feature defaults to disabled and requires signed activation.

Use [boot recovery](docs/infrastructure-boot-recovery.md) for the acceptance matrix and activation requirements. An older stopped application may require the separately approved [portfolio recovery](docs/current-portfolio-recovery.md) process. Never infer eligibility from an exit code or edit state to fabricate recovery evidence.

Primary references are [Phase 6 release runbook](docs/ec2-phase6-release-runbook.md), [workload release](docs/phase-6-workload-release.md), [trust rotation](docs/phase-6-trust-rotation.md), [migration recovery](docs/phase-6-migration-recovery.md), [registry recovery](docs/phase6-registry-recovery-runbook.md) and [release governance](docs/release-approval-governance.md).

## Operational command reference

All commands are illustrative and run in the stated environment. Production Linux commands require prior permission for the specific host access, and AWS commands require the owner's approved read-only role. Use local/disposable configurations for development and tests. Keep credential values, identifiers, private endpoints, log payloads and configuration output private. Never use a production environment file as a development template.

### Windows PowerShell — repository and development

Run from the repository root unless specified. Git operations require repository access for remote reads and write permission for feature-branch publication. The other commands use local development dependencies and, where needed, local database/Redis credentials configured privately.

| Command | State effect and expected result | Failure interpretation |
| --- | --- | --- |
| `git status --short --branch` | Read-only; displays active branch and changes. | Unexpected files may be user work; preserve them. |
| `git branch --show-current` | Read-only; prints branch name. | Empty response can indicate detached HEAD. |
| `git log -5 --oneline` | Read-only; recent commit history. | Missing refs indicate checkout issues. |
| `git fetch origin main` | Updates local remote ref; uses GitHub access. | Network, authorization or missing ref failure. |
| `git switch -c docs/your-change origin/main` | Creates local feature branch from fetched main; clean/index-compatible worktree required. | Existing branch or conflicting local changes. |
| `git diff -- README.md` | Read-only; inspect only intended document changes. | Empty output means no unstaged README diff. |
| `git diff --check` | Read-only; clean output and exit 0 for whitespace validation. | Correct reported whitespace defects. |
| `docker compose ps` | Read-only observation through local Docker access; service states. | Docker unavailable, wrong project or services absent. |
| `docker compose config --services` | Read-only; prints service names without expanding environment output. | Invalid Compose file or local config. |
| `npm run db:validate` | Validates local Prisma schema/config; no migration execution. | Missing generated dependencies, configuration or schema error. |
| `npm run db:status` | Queries local migration ledger with configured development DB credentials. | DB unreachable, pending or divergent migrations. |
| `npm run test -w @cloudpilot/queue` | Runs local queue tests; local fixture effects only. | Missing build artifacts or queue contract regression. |
| `npm run test:build -w @cloudpilot/worker` | Runs focused local build-engine tests. | Missing prerequisites or build policy regression. |
| `npm run test:assistant -w web` | Runs local assistant policy/gateway tests with fixtures. | Dependency or policy regression. |
| `npm run dev -w @cloudpilot/api` | Starts local API and builds prerequisite runtime packages. | Configuration, port or dependency readiness error. |
| `npm run dev -w @cloudpilot/worker` | Starts local worker; may process jobs in configured local queue. Ensure local test DB/Redis only. | Queue or worker capability/config error. |
| `npm run dev -w web` | Starts local Next.js development console. | Port conflict, dependency or frontend config error. |
| `git add -- README.md` | Stages reviewed document only. | Path or index problem. |
| `git commit -m "docs: update CloudPilot README"` | Creates local commit; inspect staged diff first. | Missing identity, hooks or empty staged diff. |
| `git push -u origin HEAD` | Publishes the current named feature branch; require GitHub write access and check branch first. | Authentication, protection or non-fast-forward error. |
| `gh pr create --base main --head docs/your-change --title "docs: update CloudPilot README" --body "README-only change"` | Creates a PR after pushing the matching branch; authenticated GitHub CLI required. | Missing remote branch, access or existing PR. |

Development setup is described in [Repository structure and development guide](#repository-structure-and-development-guide). Use already installed dependencies when compatible. Tests must never target a production database, queue, GitHub installation or live runtime.

### Ubuntu/Linux — authorized health inspection

These examples are for an already authorized Linux environment. Use restricted observation access as available. Commands inspect service state and do not start, stop, deploy or reconfigure workloads. Host operators must obtain permission before any access to production. Never dump complete Docker inspection, environment, unit definitions or unfiltered application logs into public tickets.

| Command | Expected result / purpose | Access and failure interpretation |
| --- | --- | --- |
| `uptime` | Host uptime and load average. | Local shell; high load may signal contention. |
| `free -h` | Available RAM and swap. | Local shell; low available memory warrants review. |
| `df -h` | Filesystem size and usage. | Local shell; full volumes can prevent builds and database writes. |
| `lsblk` | Storage attachment and mount overview. | Local shell; missing expected volume requires review. |
| `systemctl is-active docker` | Reports active Docker service. | Local shell; inactive/failed requires authorized diagnosis. |
| `systemctl --failed --no-pager` | Lists failed units. | Local shell; failures need service-specific review. |
| `docker ps --format '{{.Names}} {{.Status}}'` | Container health/state overview. | Approved Docker observation access; lack of expected runtime may indicate shutdown or reconciliation. Docker socket access is privileged. |
| `docker compose ps` | Compose service state for the approved project. | Approved Docker access; wrong project or unhealthy dependencies possible. |
| `pg_isready` | PostgreSQL accepting connections on the configured local endpoint. | PostgreSQL client and scoped connection configuration; readiness failure can mean host, socket or startup issue. |
| `redis-cli PING` | PONG for an approved authenticated Redis connection. | Local Redis client with credentials provisioned privately if required; NOAUTH/denial/refusal distinguish authentication and transport issues. |
| `sudo nginx -t` | Syntax and referenced-file validity check. | Approved elevated shell; failure suggests bad include, config or certificate access. |
| `sha256sum --check "$REVIEWED_MANIFEST"` | Verifies checksum entries against staged files in a controlled verification directory. | Read permission and a reviewed local checksum manifest. Missing or mismatched files fail validation. Verify the manifest signature through the signed toolkit separately. |

Set the shell variables for the following commands to reviewed local-only values. For Prometheus readiness, query `/-/ready` against the authorized local Prometheus origin and inspect the authenticated/operator target view for fresh scrapes. HTTP 200 readiness plus six expected healthy targets is the documented acceptance target; missing or stale targets require collector-specific review. Use `curl --fail --silent --show-error "$PROMETHEUS_ORIGIN/-/ready"` (read-only local HTTP request, with approved access as required). An unreachable endpoint, HTTP error or timeout indicates a readiness or connectivity issue. Use `journalctl -u "$APPROVED_UNIT" --since "15 minutes ago" --lines 50 --no-pager` in an authorized Linux shell to inspect a bounded service log window. Journal access requires the appropriate OS permissions, changes no service state and returns recent entries or an access/missing-unit error. Sanitize output before sharing. Run the exact versioned signed release verifier in its authorized verification mode as described by the [release runbook](docs/ec2-phase6-release-runbook.md); verify artifact identity, signature, toolkit and effective policy evidence. An unknown command profile or missing trust anchor blocks release verification.

### AWS CLI — read-only inventory examples

Use PowerShell or an authorized administrative shell with the AWS CLI configured through the owner's approved read-only credential mechanism. Every example queries AWS without modifying resources. Confirm the account and region first. Outputs may contain privileged identifiers; keep them in the restricted operational context and avoid posting raw JSON.

| Command | Expected result / purpose | Failure interpretation |
| --- | --- | --- |
| `aws sts get-caller-identity` | Current AWS identity/account confirmation. | Expired credentials or wrong credential chain. |
| `aws configure get region` | Configured default region. | Empty result means specify an approved region explicitly. |
| `aws ec2 describe-instances --region ap-southeast-2 --query "Reservations[].Instances[].{State:State.Name,Type:InstanceType}"` | Instance states and types in the region. Identify the two owned roles privately. | Wrong region, role or permissions; broad results may contain unrelated resources. |
| `aws ec2 describe-volumes --region ap-southeast-2 --query "Volumes[].{Size:Size,State:State,Encrypted:Encrypted}"` | EBS volume state, size and encryption; check attachments privately. | Missing volume or access requires owner review. |
| `aws ec2 describe-snapshots --region ap-southeast-2 --owner-ids self --query "Snapshots[].{State:State,Start:StartTime}"` | Owner snapshot completion and age. | No recent snapshots, wrong region or permission. |
| `aws s3api get-bucket-location --bucket cloudpilot-prod-static-assets` | Location metadata of documented static bucket. | AccessDenied, missing bucket or changed ownership. |
| `aws cloudfront list-distributions --query "DistributionList.Items[].{Status:Status,Enabled:Enabled}"` | CDN distribution state. | Missing distribution, permission or incomplete status. |
| `aws route53 list-hosted-zones --query "HostedZones[].Config.PrivateZone"` | Hosted zone inventory scope. Confirm actual DNS provider separately. | Empty result may mean DNS is hosted elsewhere; permission errors require review. |
| `aws ec2 describe-security-groups --region ap-southeast-2 --query "SecurityGroups[].{Ingress:IpPermissions,Egress:IpPermissionsEgress}"` | Rules for authorized security groups; review intended isolation privately. | Review ownership, region and group scope before interpreting. |

Billing, credit balance, expiry, cost forecasts and actual DNS records should be reviewed in the owner's authorized AWS/account consoles. AWS credentials must never appear in commands, shell transcripts, screenshots, README examples or PRs.

## Production shutdown and January 2027 restart

The owner intentionally stopped both EC2 instances in December 2026 to preserve promotional credits. The planned restart is an owner-controlled operational event for the January demonstration, approximately 10–15 January 2027. Public services can remain unavailable throughout the stop window. The shutdown decision and expected demonstration dates are owner-supplied context.

### Read-only preflight before asking the owner to start

- [ ] Confirm credit balance, expiration, billing and the approved budget/window.
- [ ] Confirm the two instance roles, attached EBS, encryption, ownership and recent approved backups or snapshots.
- [ ] Confirm public address/EIP behavior, expected DNS mapping and TLS validity after restart.
- [ ] Review the upstream main, pending PR #83, exact signed production release, retained images, rollback candidate and recovery toolkit.
- [ ] Establish whether durable boot recovery was signed and enabled and whether the prior Docker generation evidence is available. Check applicable systemd readiness design and migrations.
- [ ] Obtain explicit owner approval for any EC2 start, production host access, operational activation or paid infrastructure. Only the owner or explicitly authorized operator performs those operations.

### Ordered verification after owner-approved startup

- [ ] Verify both hosts' state, disk space, time, service readiness and isolated backend identity. Respect the approved boot sequence.
- [ ] Verify PostgreSQL readiness and migration ledger, expected grants and submission fence state.
- [ ] Verify Redis connectivity, persistence and effective ACL compatibility, including scoped log subscriptions and metrics collection.
- [ ] Verify API and worker readiness, worker capability/heartbeat, pending durable work and maintenance state.
- [ ] Verify Nginx syntax, signed console access mode, TLS, DNS, public landing/login and authenticated dashboard reachability.
- [ ] Verify versioned CDN assets, manifest integrity, HTTP responses and browser rendering.
- [ ] Check each Persona signed audience receipt and policy against the running release, then validate public chat and authenticated assistant under scoped access.
- [ ] Verify Prometheus readiness, target freshness, operator metrics access and real deployment CPU/memory/running-state data. Confirm alerts API admission and evaluation state.
- [ ] Verify existing customer runtime identity, desired state, qualified boot evidence, actual readiness, route ownership and HTTPS. Keep excluded or ambiguous workloads pending owner review.
- [ ] Review admission independently at ingress, database, Redis, worker and isolated execution backend. Confirm all required gates and exact release authorization before any opening.
- [ ] With separate authorization, conduct one controlled deployment in an approved test workspace from an independently selected supported repository; confirm source SHA, build, logs, runtime, health, HTTPS and monitoring.
- [ ] Record privately reviewed evidence, remaining failures, presentation readiness, budget remaining and the approved end of the beta window.

If any prerequisite is missing, maintain the appropriate protective state and use the owner-approved recovery procedure. Previous successful signing and rehearsal are historical evidence. Actual recovery and customer-visible behavior require fresh observations after startup.

## Cost optimization

CloudPilot's December 2026 cost-saving decision preserved the remaining AWS promotional credits by stopping both EC2 compute instances. The credit context is a dated owner-reported snapshot; exact balance, expiration and current costs have not been verified.

| Cost area | Operational implication |
| --- | --- |
| EC2 compute | Stopping eligible on-demand instances avoids their running compute usage during downtime. Instance sizing must accommodate control-plane services and workload build peaks independently. |
| EBS and snapshots | Persistent disks, snapshots and backups can continue incurring storage charges while compute is stopped. |
| Public IPv4 | Public addresses, including retained allocations, may incur charges. Confirm allocation and current pricing. |
| S3 and CloudFront | Stored assets, requests, cache misses and data delivery may incur ongoing charges. Versioned assets need a retention policy compatible with rollback. |
| DNS | Domain registration, hosted zones and query charges may continue according to the provider. |
| Workloads | Builds and deployments consume CPU, RAM, disk, time and data transfer. Enforce approved quotas, bounded concurrency, cleanup and retention. |

Plan a short, bounded beta window around the college demonstration and owner-approved capacity. Choose instance sizes after measurement, monitor actual consumption and close access when the approved budget/window ends. Promotional credits offset eligible charges subject to their terms; cost controls and current billing verification remain necessary.

## January 2027 college presentation

**Target window:** approximately 10–15 January 2027, subject to owner readiness and college scheduling. The goal is to demonstrate a working AI-powered DevOps SaaS to faculty, students, developers and prospective beta users.

### Demonstration sequence

1. Explain the problem of manually transforming application source into a reliably hosted service. Show the two-host architecture and trust boundaries.
2. Open the landing page, optionally demonstrate public Persona product chat, then sign in to a prepared demonstration account.
3. Enter the authorized workspace and import a permitted small GitHub repository with a known supported build plan. Show the resolved commit SHA.
4. If the approved live canary and admission gates are open, request one controlled deployment. Show asynchronous build phases, sanitized build logs and health readiness.
5. Visit the generated customer HTTPS URL and demonstrate runtime state and resource metrics tied to the actual deployment.
6. Show the assistant interpreting authorized deployment evidence. Present the difference between workspace views and operator monitoring, using only an approved account.
7. Explain a real recorded failure state or use a local/disposable failure fixture. Show the error classification, logs and recovery concept. Live failure injection and recovery actions require separate approval.
8. Discuss capacity, tenant isolation, cost, planned improvements and the limited beta window; take questions.

### Acceptance checklist

- [ ] Owner-approved startup and complete verification checklist passed.
- [ ] Landing, signup/login, relevant authenticated dashboard routes and CDN CSS/JS render correctly.
- [ ] A fresh authorized repository was retrieved at a verified immutable SHA and built in the isolated backend.
- [ ] The intended application is healthy at its generated HTTPS URL with actual runtime observations and logs.
- [ ] An operator can view permitted platform metrics; ordinary workspace users are restricted appropriately.
- [ ] Public and dashboard Persona audiences work with their reviewed policies.
- [ ] Failure handling can be demonstrated safely from a recorded example or disposable fixture.
- [ ] Prepared sanitized screenshots, source and architecture diagrams are available if live AWS access is unavailable.
- [ ] No production credentials, private infrastructure identifiers, unrestricted operator capabilities or real customer data are displayed.

CloudPilot overlaps with Vercel, Render and Railway in the goal of simplifying developer deployments. Its current differentiating emphasis is an inspectable DevOps control plane, isolated execution, deployment evidence, operational monitoring and a policy-scoped AI assistant. Position this as an engineering project and emerging beta offering. Production-scale reliability, ecosystem coverage and commercial parity have not been established.

## Known limitations and unfinished work

- **Fresh independent end-to-end deployment:** validate a new repository import through real isolated build, runtime readiness, HTTPS, logs and resource monitoring after startup and all signed admission gates.
- **Recovery:** PR #77 is merged; actual production signed activation, qualified shutdown evidence and restart/reboot behavior need revalidation. Ambiguous historical stopped workloads need separately authorized handling.
- **Pending engineering PRs:** PR #83 remains open at the snapshot. Confirm review and merged commit before relying on its permanent probe or platform-route changes. PR #78 (migration grant compatibility) and PR #79 (signed recovery toolkit dependency closure) are also open. Review them before selecting a migration or recovery candidate.
- **Feature activation:** effective alert evaluation, automatic recovery, Persona audiences, customer runtime policy and admission must be independently observed. Default local flags disable privileged execution/features.
- **Framework coverage:** only supported detection and build configurations are implemented. Repository layout, application dependencies and listener requirements can require manual config.
- **Sandbox and browser isolation:** two-host separation and hardened containers are pieces of the security model. Verify metadata, network, resource and tenant boundaries under representative workloads and sibling-domain browser constraints. Local Docker is suitable for controlled development.
- **Monitoring:** deployment resource history is process-local and limited to approximately twenty minutes; restart clears it. Network receive/transmit rates are unsupported in the documented UI; Grafana's present EC2 activation is unknown.
- **Data durability:** confirm database backups, snapshot/restore consistency, Redis ACL persistence, image store and retained workload identity after restart.
- **Multi-user scale:** sustained concurrent builds, multi-tenant runtime capacity, resource contention, throughput and cost ceilings require measurement before expanding beta.
- **Security:** continue reviewing dependency advisories, active grants and credentials through authorized processes. [Security advisory history](docs/security.md) describes an older Prisma/Effect issue; current manifest pins Prisma 7.10.1 and has dependency overrides. Verify actual lockfile and advisory status before reporting resolution. [Production monitoring runbook](docs/production-infrastructure-monitoring.md) records outstanding credential remediation requiring private owner follow-up.
- **Cost:** live balance, cost ceilings, instance sizing and beta duration are owner decisions. No automatic restart or scale-up is assumed.

## Repository structure and development guide

This tree reflects tracked source at the reviewed upstream baseline (selected subdirectories).

```text
CloudPilot/
├── apps/
│   ├── api/                    Express API, auth, deployment and monitoring
│   ├── isolated-backend/       Isolated build and runtime service
│   ├── web/                    Next.js dashboard and Persona gateway
│   └── worker/                 Queue processors, build, runtime, health, recovery
├── packages/
│   ├── alerting/               Shared alert domain contracts and logic
│   ├── database/               Prisma schema, migrations and shared client
│   ├── infra-metrics/          Infrastructure metrics package
│   ├── metrics/                Application metrics support
│   └── queue/                  Queue contracts and coordination
├── infrastructure/
│   ├── aws/                    Release, verification, containment and host tooling
│   ├── infra-metrics/          Workload infrastructure observations
│   ├── infra-metrics-control/  Control-plane metrics collector
│   ├── isolated-backend/       BuildKit, gVisor, CNI and systemd configuration
│   ├── monitoring/             Prometheus, Grafana and Compose profiles
│   ├── nginx/                  Edge routes and signed access mode templates
│   └── terraform/aws/          AWS and isolated execution IaC definitions
├── .github/workflows/          CI and candidate/rehearsal workflows
├── docs/                       Historical phases, architecture and runbooks
├── scripts/                    Build verification helper
├── docker-compose.yml         Local PostgreSQL and Redis
├── .env.example                Development configuration template
├── package.json                npm workspaces and scripts
├── package-lock.json           Resolved dependency lockfile
├── README.md
└── LICENSE
```

### Local development

Prerequisites are Node.js 22.12+ and npm 10+, Git, Docker Engine and Compose. Use a fresh local development configuration with local DB and Redis. On a fresh clone only, install the locked dependencies; existing compatible installations can be reused.

```powershell
git clone https://github.com/raziquehasan/CloudPilot.git
Set-Location CloudPilot
npm ci
# For a fresh local setup only, if .env does not exist
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
# Configure local-only values privately before running services
docker compose up -d postgres redis
npm run db:generate
npm run db:validate
npm run db:status
# On a disposable/local DB, apply the tracked migration history as appropriate
npm run db:migrate:deploy
npm run db:build
npm run queue:build
npm run build:runtime-packages
```

These commands install dependencies, start local containers, generate/build local outputs and apply migrations to a verified local development database. Use the tracked migration history and avoid creating migrations merely to align a production DB. Resolve any Prisma migration mismatch before continuing. The example intentionally relies on the existing local configuration template. Populate credentials through private local configuration, and ensure development GitHub installations and Persona credentials are separate from production when using those integrations.

In three terminals from the workspace root, after prerequisites are available:

```powershell
npm run dev -w @cloudpilot/api
# Separate terminal
npm run dev -w @cloudpilot/worker
# Separate terminal
npm run dev -w web
```

The normal local dashboard is [localhost:3000](http://localhost:3000) and the API uses its configured local address (default localhost:8000, with v1 routes). The development-only `/assistant-preview` provides sample evidence and simulated streaming without production access. Retain default-disabled execution and feature policy until a controlled local or disposable environment meets its trust requirements.

For tests, choose the affected workspace's scripts in its package manifest. Full monorepo builds, integration rehearsals and live GitHub retrieval tests require prerequisites and an explicit reason. For documentation-only changes, review Markdown links, headings, diagrams, diff and credential exposure without rebuilding the monorepo.

## Troubleshooting and incident history

The troubleshooting sequence starts with evidence about environment availability, authorized identity, release version and effective policy. Diagnose using read-only observations in the appropriate environment. An approved production change must follow its signed release/recovery procedure.

| Symptom | Likely diagnostic path | Required action boundary |
| --- | --- | --- |
| Website unavailable | Confirm owner-directed EC2 shutdown, DNS/address mapping and certificate validity. | Obtain owner approval before any host lifecycle operation. |
| Login HTTP 403 | Compare signed intended access mode with the actual edge policy. Check authentication, origin and rate-limit behavior. | Any access policy change needs signed authorization. |
| CDN CSS/JS HTTP 403 or missing styling | Compare versioned asset manifest against actual CDN responses and digests; ensure release publication completed. | Asset publication or cache/DNS changes require approval. |
| Platform monitoring 404 | Confirm release contains the expected allowlist and route reaches API. Review pending PR #83. | Signed edge/release change; retain explicit operator authorization. |
| Platform alerts 404 | Verify alert edge routing, active alerts profile and API path contract. | Controlled release/activation required. |
| Operator metrics 401/403 | Verify session and explicit platform operator grant. Workspace ownership alone is insufficient. | Any grant assignment requires approved identity/role change. |
| Persona disabled/unconfigured | Check active web release, audience policy, pinned agent version and signed receipt compatibility. | Coordinated signed policy activation required. |
| Deployment admission fails | Inspect maintenance state, DB fence, Redis ACL, worker identity/heartbeat and execution dispatch readiness. | Keep admission closed if uncertain; authorized coordinated reopening only. |
| Release trust anchor missing | Stop verification and reconcile approved trust material and exact artifact identity. | Follow signed trust rotation/recovery; do not bypass verification. |
| Worker capability mismatch | Confirm exact worker release, expected execution mode, backend identity and qualified capability evidence. | Review and authorize compatible release or infrastructure fix. |
| Redis connectivity or subscription failure | Check local connection readiness, role policy, persistence and required channel access. | Approved ACL/configuration remediation; protect maintenance barriers. |
| PostgreSQL migration failure | Inspect authorized migration status, contiguous migration history and role grants. | Signed migration recovery only; preserve evidence and data. |
| Docker/BuildKit build failure | Check framework/build context, policy rejection, isolated capability, storage/resource headroom and sanitized build logs. | Controlled test/retry through normal deployment pipeline after cause is corrected. |
| Runtime stopped or stale route | Verify desired state, latest attempt, image/ownership, startup evidence and actual endpoint. | Follow boot recovery or authorized lifecycle intent; preserve explicit stops. |

The detailed references for these failure modes are [production access](docs/production-console-access.md), [release runbook](docs/ec2-phase6-release-runbook.md), [production infrastructure monitoring](docs/production-infrastructure-monitoring.md), [Persona activation](docs/production-persona-activation.md), [submission containment](docs/production-submission-containment.md), [trust rotation](docs/phase-6-trust-rotation.md) and [boot recovery](docs/infrastructure-boot-recovery.md). Runbooks may refer to historical environment settings and operational commands. Read and reconcile them privately against the active release before executing any owner-approved step.

## Project timeline

The dates below are derived from repository Git history and merged PR records. The December production observations and shutdown are supplied by the owner.

| Date | Milestone |
| --- | --- |
| 24 Nov 2026 | [Initial foundation](https://github.com/raziquehasan/CloudPilot/commit/3aec789), PostgreSQL/Redis/BullMQ, authentication and workspace implementation. |
| 25–26 Nov | GitHub App repository authorization, deployment lifecycle, transactional outbox, secure source retrieval and Docker build engine. |
| 27 Nov | Container runtime engine and real-time deployment logs. |
| 30 Nov–1 Dec | AWS Terraform and inventory foundation, metadata protection, startup readiness, runtime reconciliation, health/recovery and durable maintenance admission. |
| 1–2 Dec | Infrastructure dashboard, premium AI assistant, CI and full-stack release rehearsal foundations. |
| 4–5 Dec | Public landing/console release, signed console and Persona production integration, workload hosting release and migration recovery. |
| 6–8 Dec | Persona restoration fixes, trust rotation, dedicated alerts integration and isolated execution infrastructure. |
| 9–15 Dec | Multi-tenant hosting, remote execution trust, image identity/durability, backend and deployment reliability, Phase 4 engineering closure and release feature activation. |
| 19 Dec | [PR #77](https://github.com/raziquehasan/CloudPilot/pull/77) merged durable isolated infrastructure boot recovery. |
| 20 Dec | [PR #80](https://github.com/raziquehasan/CloudPilot/pull/80) merged signed persistent console modes; [PR #82](https://github.com/raziquehasan/CloudPilot/pull/82) merged infrastructure monitoring and Redis ACL compatibility. |
| 20–22 Dec | Owner-reported CDN, platform monitoring/alerts routing and Persona fixes; [PR #83](https://github.com/raziquehasan/CloudPilot/pull/83) open with the proposed regression protection and passing historical rehearsal run. |
| Dec 2026 | Owner intentionally stopped both production EC2 hosts to conserve promotional credits. |
| 10–15 Jan 2027 | Planned college demonstration and limited-duration beta, conditional on owner approval and readiness checklist. |

## Contributing and credits

- Founder and developer [Razique Hasan](https://github.com/raziquehasan).
- Contributor Raiyan Hasan for the Persona-powered AI assistant experience.
- CloudPilot is distributed under the [MIT License](LICENSE).

Contributions should use feature branches and PRs against protected main. Keep changes focused, preserve historical applied migrations and security boundaries, and validate affected behavior with targeted checks. Include evidence and known gaps in the PR. Never include credentials, signing material, private configuration, session cookies or production access details in publicly committed files.

## Instructions for Future ChatGPT / Codex / AI Engineering Sessions

1. Read this entire README, then inspect current Git status, branch, remote, recent commits and open PRs. Reconcile dates and source changes before acting. Start from current main on a feature branch when appropriate and preserve user work.
2. Treat production status as time-bound evidence. A merged PR, old health screenshot, CI pass, signed bundle or historical runbook is insufficient to establish current enabled features, running instances or actual customer availability.
3. Both production EC2 instances were intentionally stopped in December 2026. Obtain explicit owner permission for startup and any production access, paid resources or infrastructure operation. Use the January checklist and record the actual evidence after startup.
4. Keep all keys, credentials, connection strings, passwords, cookies, tokens, private network identifiers, privileged resource identifiers and secret storage paths out of README, public PRs, terminal transcripts and screenshots. Read the source templates for configuration names and have authorized owners provision values privately.
5. Preserve PostgreSQL authority, transactional outbox, fencing, maintenance admission, compatibility with existing releases, two-host isolation, runtime ownership, and strict workspace/operator authorization.
6. Follow the existing signed release, Persona, console access, CDN publication, boot recovery and trust rotation procedures. Roles and exact-digest approvals must be verified before performing their respective operations.
7. Review current status of PRs #78, #79 and #83 and resolve outstanding review/validation separately. Preserve the main branch protection and never automatically merge a PR without the owner's explicit instruction.
8. Reuse compatible installed tooling and targeted local tests. Avoid unnecessary dependency installs, full monorepo builds, live smoke tests and expensive rehearsals; run required validation for the changed scope in an authorized environment.
9. For any engineering change, establish an executable validation path at normal entry points without production side effects. Keep unverified assumptions explicit and report failed checks and blockers honestly.
10. Prioritize the owner's demonstration goals and known limitations. Complete the controlled new deployment validation and restart acceptance before confidently reporting production readiness.

The existing repository documentation is maintained as a record of engineering decisions and operational procedures. Use this handoff as the starting context, then use current GitHub state, approved release evidence and scoped runtime observations to continue the project responsibly.
