# CloudPilot isolated execution backend image.
# Build context: repository root.
#   docker build -f apps/isolated-backend/Dockerfile -t cloudpilot-isolated-backend .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/isolated-backend/package.json apps/isolated-backend/
RUN npm ci --workspace @cloudpilot/isolated-backend --include-workspace-root=false
COPY apps/isolated-backend apps/isolated-backend
RUN npm run build -w @cloudpilot/isolated-backend

FROM node:22-alpine
# python3 is required by the verified artifact pipeline
# (verify-image-archive.py / verified-artifact-stream.py).
RUN apk add --no-cache python3
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/isolated-backend ./apps/isolated-backend
COPY --from=build /app/apps/isolated-backend/dist ./dist
COPY --from=build /app/apps/isolated-backend/package.json ./package.json
# Durable state (image ownership registry) and build
# workspaces must exist and be writable by the service
# user; deployments should mount persistent volumes here.
RUN mkdir -p /var/lib/cloudpilot-isolated/state /var/lib/cloudpilot-isolated/work \
    && chown -R node:node /var/lib/cloudpilot-isolated
USER node
EXPOSE 8090
CMD ["node", "--enable-source-maps", "apps/isolated-backend/dist/index.js"]
