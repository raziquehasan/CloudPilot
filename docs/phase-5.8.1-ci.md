# Phase 5.8.1 GitHub Actions CI

[CI](../.github/workflows/ci.yml) runs on pushes to `main`, pull requests
targeting `main`, and manual dispatch. A newer run for the same ref cancels
the previous run. Both jobs use GitHub-hosted Ubuntu 24.04, Node.js 22, and
`npm ci` with npm's download cache keyed by the root lockfile.

| Check | Expected validation |
| --- | --- |
| Backend | Generate the Prisma client, type-check database and queue, build database, queue, alerting and metrics, check runtime package imports, type-check worker and API, run the API unit suite, and compile the API for production. |
| Frontend | Generate Next.js route types, run TypeScript with `--noEmit`, and run the Next.js production build with its standard type validation. |

The API test step includes in-process HTTP tests backed by fixtures. The
deployment API test file requires PostgreSQL and Redis. The live Prometheus,
PostgreSQL alerting, and GitHub repository suites also require their own
services or credentials. Those integration suites stay opt-in.

CI supplies fixture PostgreSQL and Redis URLs on loopback port 1. Prisma
generation requires the PostgreSQL URL for config parsing. API tests use
`NODE_ENV=test`, where the API validator permits an unset `AUTH_SECRET`.
The API and worker processes are never launched. AWS inventory, EC2 metadata
lookup, health monitoring, manual recovery, and automatic recovery are
disabled in the backend job. Frontend API and Persona settings use their
existing defaults or request-time checks. No repository secrets or service
containers are required. The Next.js build needs network access to Google
Fonts for Geist and Geist Mono.

The workflow grants only `contents: read`, and checkout disables credential
persistence. Both official actions are pinned to full release commit SHAs.
The jobs stop at validation and have 20-minute and 25-minute limits.

## Local verification

Use a clean checkout with Node.js 22.12 or newer in the 22.x line and a
PowerShell session without production environment variables or dotenv files.
From the repository root, run the backend commands in order.

```powershell
$env:DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/cloudpilot_ci'
$env:REDIS_URL = 'redis://127.0.0.1:1'
$env:AWS_INVENTORY_ENABLED = 'false'
$env:AWS_EC2_METADATA_DISABLED = 'true'
$env:HEALTH_MONITORING_ENABLED = 'false'
$env:MANUAL_RECOVERY_ENABLED = 'false'
$env:AUTO_RECOVERY_ENABLED = 'false'

npm ci
npm run db:generate
npm run db:typecheck
npm run queue:typecheck
npm run db:build
npm run queue:build
npm run build:runtime-packages
npm run worker:typecheck
npm run typecheck -w @cloudpilot/api

Push-Location apps/api
try {
    $env:NODE_ENV = 'test'
    $tests = Get-ChildItem test/*.test.ts -Name |
        Where-Object { $_ -ne 'deployment-api.test.ts' -and $_ -notlike '*-live.test.ts' } |
        ForEach-Object { "test/$_" }
    node --import tsx --test @tests
} finally {
    Remove-Item Env:NODE_ENV
    Pop-Location
}
npm run build -w @cloudpilot/api
```

Use the frontend job on memory-constrained machines. To reproduce it on a
machine with sufficient memory, run these after `npm ci`.

```powershell
$env:NEXT_TELEMETRY_DISABLED = '1'
npm exec -w web -- next typegen
npm exec -w web -- tsc --noEmit
npm run build -w web
```

## Dependency advisories

The existing lockfile patch pins `cross-spawn` to 7.1.2. The earlier
production dependency audit recorded two advisory families. See the
[dependency advisory notes](aws-inventory-dependency-advisories.md) for the
dependency paths.

- `effect` via Prisma configuration. [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw)
- Nested `zod` via the Persona dependency chain. [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)

To refresh the advisory report separately, run `npm audit --omit=dev`.
CI gates on the build and test steps listed above.

## Validate the branch on GitHub

After reviewing and pushing the CI validation branch, open a pull request
targeting `main`. The pull request triggers both checks. GitHub requires
the workflow to be present on the default branch before manual dispatch is
available.
