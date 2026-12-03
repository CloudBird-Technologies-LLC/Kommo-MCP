# syntax=docker/dockerfile:1
# Kommo MCP server. Works on Easypanel, Coolify, Dokploy, CapRover, Railway, Render, plain Docker…
# Configuration comes from environment variables (see .env.example); nothing secret is baked into the image.

# ───────── Build ─────────
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# ───────── Runtime ─────────
FROM node:22-alpine
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TRUST_PROXY=1 \
    TENANTS_FILE=/app/tenants.json \
    AUDIT_LOG_FILE=/app/data/audit.log     ACCESS_KEYS_FILE=/app/data/access-keys.json
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# /app/data holds the access keys (hashes) and the audit log: mount a volume there so they survive redeploys.
# Manage keys at /admin (with ADMIN_TOKEN) or from the console: node dist/cli.js keys create <label>
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/index.js"]
