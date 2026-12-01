# Dependency advisories

The local `npm audit --omit=dev --json` run reported nine high-severity package
entries. These are propagated package findings across two advisory families.

| Direct advisory | Affected dependency chain |
| --- | --- |
| [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw) | `effect` through `@prisma/config` and `prisma` |
| [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | Nested `zod` through `@ag-ui/core`, `rcp-sdk`, and Persona packages |

Review supported upstream updates and verify Prisma and Persona compatibility
before remediation. This phase does not downgrade Prisma, add overrides, or
run audit auto-fixes. The pre-existing lockfile change is separate from this
implementation.
