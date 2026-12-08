# SignalWire API — a SEPARATE image and process from the Twilio API.
#
# Build (from the repository root):
#   docker build -f deploy/signalwire/api.Dockerfile -t pstn-signalwire-api:latest .
#
# Differences from deploy/api.Dockerfile, all deliberate:
#   * builds `build:signalwire` (entry src/signalwire-main.ts), never `build`;
#   * runs NO database migration at boot or release: migrations stay owned by the
#     existing API's release step, so this app can never apply a Twilio migration;
#   * health check is /api/signalwire/health on port 3100.

FROM node:22-bookworm-slim AS base
ENV CI=true
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@11.0.0 --activate

FROM base AS deps
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

FROM deps AS build
WORKDIR /app
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY tsconfig.base.json tsconfig.json ./
RUN pnpm --filter @pstn-twilio/shared build
RUN pnpm --filter @pstn-twilio/api prisma:generate
RUN pnpm --filter @pstn-twilio/api build:signalwire
RUN pnpm --filter @pstn-twilio/api deploy --prod --legacy --config.node-linker=hoisted /out/api
RUN cp -r apps/api/prisma /out/api/prisma \
 && cd /out/api && node node_modules/prisma/build/index.js generate

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3100
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/api/package.json ./package.json
COPY --from=build /out/api/node_modules ./node_modules
COPY --from=build /app/apps/api/dist/signalwire ./dist/signalwire
COPY --from=build /app/apps/api/prisma ./prisma
USER node
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+'/api/signalwire/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/signalwire/signalwire-main.js"]
