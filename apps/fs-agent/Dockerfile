# The bridge. Runs beside FreeSWITCH, holds the Event Socket on loopback, and talks to
# the API over HTTPS. It has no dependencies at runtime by design: an npm resolution
# failure on the media-server host must not be able to stop call event reporting.
FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10002 agent \
    && useradd --system --uid 10002 --gid agent --home /app agent

WORKDIR /app
COPY --from=build /app/dist ./dist
COPY package.json ./

# The spool is mounted; the agent must be able to read it and delete only files the API
# has confirmed.
RUN mkdir -p /spool && chown -R agent:agent /app /spool

USER agent
ENTRYPOINT ["/usr/bin/tini", "--", "node", "dist/main.js"]
