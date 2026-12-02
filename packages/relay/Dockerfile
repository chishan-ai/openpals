# Multi-stage production Dockerfile for `openpals-relay`
# Build from repository root:
#   docker build -f packages/relay/Dockerfile -t openpals-relay:latest .

FROM node:24-alpine AS builder
WORKDIR /repo

RUN corepack enable && corepack prepare pnpm@10.11.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/relay/package.json packages/relay/tsconfig.json packages/relay/tsdown.config.ts ./packages/relay/
COPY packages/relay/bin ./packages/relay/bin
COPY packages/relay/src ./packages/relay/src

RUN pnpm install --filter openpals-relay... --frozen-lockfile --ignore-scripts
RUN pnpm --filter openpals-relay run build

FROM node:24-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    RELAY_HOST=0.0.0.0 \
    RELAY_PORT=8788 \
    RELAY_MAX_ROOMS=512 \
    RELAY_MAX_PEERS=64 \
    RELAY_TRUST_PROXY=true

COPY packages/relay/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /repo/packages/relay/bin ./bin
COPY --from=builder /repo/packages/relay/lib ./lib

USER node
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.RELAY_PORT || 8788) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "./bin/relay.js"]
