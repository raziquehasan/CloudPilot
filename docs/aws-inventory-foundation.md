# AWS SDK and EC2 inventory foundation

The API-only module is internal. It registers no Express routes and is not
called at startup. Workspace sessions authenticate workspace users. They do
not authorize account-wide AWS inventory. Design platform authorization,
tenant ownership, and audit requirements before exposing this data through
an API or dashboard.

`AWS_INVENTORY_ENABLED` defaults to `false`. The only accepted
`AWS_INVENTORY_REGION` is `ap-southeast-2`, matching the Terraform condition.
The SDK clients use the explicit EC2 instance metadata provider with IMDSv1
disabled. They do not use the SDK's default identity chain. Temporary session
credentials past their original expiry are rejected. The client ignores
configured AWS service endpoint overrides, and the credential wrapper rejects
IMDS endpoint override environment variables. The SDK can still resolve
metadata endpoint settings from trusted host AWS configuration. Do not set
an IMDS endpoint or mode override in the service account's shared config.

STS validates the account and assumed-role ARN and keeps only the account ID
and role name. The result does not establish application-level authorization.
EC2 requests use at most five pages of 100 entries, at most two SDK attempts
per request, and one eight-second deadline for the whole operation. Results
contain only instance ID, type, state, and a truncation flag. Tags, IP
addresses, AWS request IDs, raw errors, session names, and continuation tokens
are excluded. Errors are fixed codes and messages. SDK logs are suppressed.

## Controlled EC2 verification after separate approval

1. Use a reviewed release and run the local API suite before any EC2 changes.
   Keep the production API flag off. Confirm the metadata firewall allows the
   dedicated API UID to reach IMDSv2 and still blocks forwarded workloads.
   Do not retrieve or print metadata tokens or credentials.
2. Separately review and authorize the Terraform IAM activation. Confirm the
   approved instance profile and Sydney policy are attached before testing.
   This release makes no IAM, Terraform, or host firewall changes.
3. Run a one-shot process as the existing API identity with the API unit's
   reviewed root-owned environment files and the same Node binary and release
   path. Clear any IMDS endpoint overrides in the test environment and check
   that the service account's AWS config has none. Scope
   `AWS_INVENTORY_ENABLED=true` to the one-shot process. Do not put credential
   values or configuration file contents on its command line.
4. Import `dist/aws/index.js` and call `awsInventory.verifyIdentity()`. Compare
   the returned account and role with the separately approved values inside
   the process. Stop on mismatch. Then call `awsInventory.listInstances()`.
   Record only whether identity matched, instance count, truncation, and fixed
   failure code if applicable. Keep raw identity and inventory out of logs.
5. End the one-shot process. Leave the API flag off and the module unreachable
   from HTTP clients. Treat a truncated inventory as partial. Verify the
   normal API, deployment, monitoring, and Persona routes still work.

Dependency audit findings are tracked separately in
[Dependency advisories](aws-inventory-dependency-advisories.md).
