# syntax=docker/dockerfile:1

FROM node:26.15.0-bookworm-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
# workerd は起動時にシステムの CA 証明書を読み込む
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# Node.js 25 以降は Corepack が同梱されない
RUN npm install -g corepack@0.37.0 && corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && pnpm fetch

FROM deps AS dev
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile

FROM dev AS test
CMD ["sh", "-c", "pnpm lint:check && pnpm test"]

FROM deps AS bot-build
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter @ccscoin/bot... \
    && pnpm --filter @ccscoin/bot build \
    && pnpm --filter @ccscoin/bot deploy --prod /deploy

FROM node:26.15.0-bookworm-slim AS bot
ENV NODE_ENV=production
WORKDIR /app
COPY --from=bot-build /deploy ./
RUN mkdir /app/data && chown node:node /app/data
USER node
CMD ["node", "dist/main.js"]
