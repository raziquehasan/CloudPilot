# Restricted production console release

The public vhost uses `access-closed.conf`. A reviewed console release can replace that include with `access-restricted.conf` after both candidate services and the release gates pass. The restricted include sends Next.js requests to `127.0.0.1:3101` and API and Socket.IO requests to `127.0.0.1:8101`. Source IP restrictions apply to login and both GitHub callback flows. Dashboard requests also require a valid session. The browser carries its host-only cookies on `https://getcloudpilot.in`. GitHub's browser redirects must originate from an approved pilot address. [Landing-only rollout](public-production.md)

## Prepare and verify the signed build

Build the exact reviewed commit on the approved clean Linux builder using Node 22 and the reviewed lockfile. Use the release ID `<full commit>-<build run ID>-<attempt>`. Build with `NEXT_PUBLIC_EDGE=true`, `NEXT_PUBLIC_API_URL=https://getcloudpilot.in` and `CLOUDPILOT_RELEASE_ID` set to that ID. Publish and verify the exact build's browser asset prefix before serving its Next.js pages. Keep the complete application tree in private storage, including its built workspaces and installed dependencies. [Public asset verification](public-production.md)

On the offline signing host, use the existing provenance format with `frontend_inputs` set to `https://getcloudpilot.in`. Generate and sign the manifest with the approved toolkit and independently authenticated signing key.

```bash
python3 -I "$toolkit/cloudpilot-release-verify.py" manifest "$build_root" "$provenance" \
  --console-release-id "$release_id" > "$manifest"
openssl dgst -sha256 -sign "$offline_signing_key" -out "$signature" "$manifest"
```

Stage the matching Git commit and built tree in an immutable root-owned release directory. Authenticate the toolkit, pin the trusted key digest independently, and verify before running the candidate. The verifier checks the signed tree, commit, HTTPS origin, Next.js build ID and CDN prefix. The existing tunnel release and its verifier defaults have their original pins.

```bash
sudo python3 -I "$toolkit/cloudpilot-release-verify.py" verify "$candidate_root" \
  "$manifest" "$signature" "$public_key" "$approved_key_digest" \
  --immutable --console-release-id "$release_id"
```

## Wire the candidate and test the trusted deployment path

The candidate API uses these protected settings. Set the corresponding OAuth App callback, GitHub App callback and setup URL in GitHub under the approved registrations. Keep the OAuth secrets and GitHub App key in the existing protected runtime mechanism. The setup URL is `https://getcloudpilot.in/api/v1/github/installations/callback`.

```dotenv
NODE_ENV=production
PUBLIC_EDGE_ENABLED=true
HOST=127.0.0.1
PORT=8101
API_VERSION=v1
CORS_ORIGIN=https://getcloudpilot.in
GITHUB_CALLBACK_URL=https://getcloudpilot.in/api/v1/auth/github/callback
GITHUB_INSTALLATION_OAUTH_CALLBACK_URL=https://getcloudpilot.in/api/v1/github/installations/authorize/callback
```

Run the candidate Next.js process with `next start --hostname 127.0.0.1 --port 3101` and the same public build settings. If the authenticated assistant is approved, its server-side `API_INTERNAL_URL` is `http://127.0.0.1:8101`. Use the approved service identities, metadata firewall and writable cache/work directories outside the signed tree. The public chatbot remains closed in both vhost configurations.

Rehearse the candidate using isolated disposable dependency state. The API starts an outbox publisher, so a side-by-side candidate must use separate PostgreSQL and Redis state. Before using production state, carry out the existing signed, commit-specific cutover review with the approved baseline and target pins, independent producer containment, migration ledger and rollback gates, verified backups, and service identity checks. The current `0a4afa1` runner only accepts its pinned tunnel release. Keep the restricted include out of public ingress until the console's own signed cutover is approved. [Existing cutover and rollback gates](ec2-release-0a4afa1-operator.md)

With an approved pilot account, verify sign-in, GitHub App installation and repository import, build configuration, a deploy of an allowlisted commit, runtime health and log streaming. Record the trusted runtime's reserved loopback port. Verify an independently controlled workload hostname with its own valid HTTPS certificate, on a separate registrable site from the console. Use an explicit Nginx vhost mapping that hostname to the approved loopback runtime only after health passes. Treat the HTTPS endpoint as verified only after an external request succeeds. CloudPilot may continue to show an empty application URL until managed ingress is available. [Trusted runtime](phase-5.5-container-deployment-engine.md) · [Workload site isolation](customer-deployment.md)

## Cut over and roll back ingress

After approval, validate the complete Nginx configuration with exactly one access include, then gracefully reload Nginx and retest from an approved source and an outside source. Roll back ingress by restoring `access-closed.conf`, validating and reloading Nginx. This closes the candidate while preserving the landing. Roll back application or database state only under the approved signed backend rollback procedure, with producer admission contained and the prior service identities and evidence verified. An ingress rollback does not establish that a database rollback is safe.
