# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci
COPY apps/api apps/api
RUN npm run build --workspace=api

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/apps/api/dist apps/api/dist
# Migrations are read at runtime by dist/db/migrate.js, which resolves ../../migrations
# relative to itself.
COPY apps/api/migrations apps/api/migrations

# The embedding model cache. This directory must EXIST and be node-owned in the image:
# Docker mounts a named volume with the ownership of the image path underneath it, so an
# absent path yields a root-owned volume the non-root process cannot write. Symptom is an
# EACCES on the first embed, in production only.
RUN mkdir -p /home/node/.cache/transformers && chown -R node:node /home/node/.cache

# Never run as root. A container escape should not start with uid 0.
USER node

# Compose owns the healthcheck for the stack, but keeping it here means the image is
# correct even when run directly.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/index.js"]
