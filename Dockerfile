# syntax=docker/dockerfile:1

# better-sqlite3 requires Node >= 22. Its install is skipped (see
# pnpm-workspace.yaml) and the published prebuild is loaded instead.
FROM node:22-bookworm-slim AS build

RUN npm install -g pnpm@12.5.1

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src

RUN pnpm run build \
    && pnpm deploy --prod /out \
    && mkdir -p /out/dist \
    && cp -a dist/. /out/dist/

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8001

WORKDIR /app

COPY --from=build --chown=node:node /out/ ./

# Port 80 is a common Northflank internal port. The node user can bind it.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcap2-bin \
    && rm -rf /var/lib/apt/lists/* \
    && setcap cap_net_bind_service=+ep /usr/local/bin/node \
    && mkdir -p data uploads \
    && chown node:node data uploads

USER node

EXPOSE 80 3000 8000 8001 8080

VOLUME ["/app/data", "/app/uploads"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node --input-type=module -e "fetch('http://127.0.0.1:'+(process.env.PORT||8001)+'/').then(()=>process.exit(0)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
