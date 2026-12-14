# CloudPilot isolated execution backend image.
# Build context: repository root.
#   docker build -f apps/isolated-backend/Dockerfile -t cloudpilot-isolated-backend .
FROM docker.io/library/node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/isolated-backend/package.json apps/isolated-backend/
RUN npm ci --workspace @cloudpilot/isolated-backend --include-workspace-root=false
COPY apps/isolated-backend apps/isolated-backend
RUN npm run build -w @cloudpilot/isolated-backend

FROM docker.io/library/node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
ARG SOURCE_REVISION
LABEL org.opencontainers.image.source="https://github.com/raziquehasan/CloudPilot" \
      org.opencontainers.image.revision="${SOURCE_REVISION}"
# python3 is required by the verified artifact pipeline
# (verify-image-archive.py / verified-artifact-stream.py).
RUN apk add --no-cache python3
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/isolated-backend ./apps/isolated-backend
# Explicitly package the Python verifiers at the exact paths the
# compiled runtime resolves (../src/*.py relative to dist/). COPY
# fails the build if any source file is absent from the context.
COPY --from=build /app/apps/isolated-backend/src/verify-image-archive.py ./apps/isolated-backend/src/verify-image-archive.py
COPY --from=build /app/apps/isolated-backend/src/verified-artifact-stream.py ./apps/isolated-backend/src/verified-artifact-stream.py
COPY --from=build /app/apps/isolated-backend/src/sealed-artifact.py ./apps/isolated-backend/src/sealed-artifact.py
COPY --from=build /app/apps/isolated-backend/dist ./dist
COPY --from=build /app/apps/isolated-backend/package.json ./package.json
# Durable state (image ownership registry) and build
# workspaces must exist and be writable by the service
# user; deployments should mount persistent volumes here.
RUN mkdir -p /var/lib/cloudpilot-isolated/state /var/lib/cloudpilot-isolated/work \
    && chown -R node:node /var/lib/cloudpilot-isolated
USER node
# Fail the image build if any verifier required by the verified
# artifact pipeline is absent, empty or unreadable by the runtime
# (non-root) user. Runs as `node`, matching production execution.
RUN node -e "const fs=require('fs');for(const f of ['verify-image-archive.py','verified-artifact-stream.py','sealed-artifact.py']){const p='apps/isolated-backend/src/'+f;const s=fs.statSync(p);if(!s.isFile()||s.size===0)throw new Error('missing or empty '+p);fs.accessSync(p,fs.constants.R_OK)}" \
    && node -e "require('child_process').execFileSync('python3',['--version'],{stdio:'inherit'})"
EXPOSE 8090
CMD ["node", "--enable-source-maps", "apps/isolated-backend/dist/index.js"]
