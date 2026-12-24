# Standalone image, built from a checkout of this repo alone (CI, flect deploy):
#   docker build --platform linux/amd64 -t billing-service:<tag> .
#
# The package.json files name their @baseworks/* siblings as `workspace:*` (the
# private monorepo). The builder rewrites them to their published npm versions
# (.github/scripts/standalone-deps.mjs) and builds the client in clients/ts
# first, so the service bundles the client of this same commit. tsup bundles
# the @baseworks/* deps into dist (see tsup.config.ts noExternal), so the runtime
# is just node + dist. Local dev uses the shared plane image (Dockerfile.workspace).

# node:22.24.0-alpine (node:22-alpine on 2026-12-11); Dependabot (docker) keeps the digest current.
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
# npm 10 (Node 22's) crashes on the overrides standalone-deps.mjs writes
# ("Cannot read properties of null (reading 'edgesOut')"); npm 11 does not.
RUN npm install -g npm@11.21.3 --no-audit --no-fund

COPY .github/scripts/standalone-deps.mjs ./.github/scripts/
COPY clients/ts ./clients/ts
RUN cd clients/ts \
 && node ../../.github/scripts/standalone-deps.mjs package.json \
 && npm install --no-audit --no-fund \
 && npm run build

COPY package.json ./
RUN node .github/scripts/standalone-deps.mjs package.json --local @baseworks/billing=./clients/ts \
 && npm install --no-audit --no-fund

COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN npm run build

# Native/CJS externals kept out of the bundle (ioredis for a redis:// kv).
# Installed here so the runtime needs no npm.
RUN mkdir /runtime \
 && cd /runtime \
 && echo '{"type":"module","private":true}' > package.json \
 && npm install --no-audit --no-fund --omit=dev @libsql/client@^0.14.0 ioredis@^5.0.0


# node:22.24.0-alpine (node:22-alpine on 2026-12-11)
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
LABEL org.opencontainers.image.source="https://github.com/dotlabshq/billing-service" \
      org.opencontainers.image.description="billing-service: the baseworks usage-based billing capability"

# No package managers at runtime: npm, npx, corepack and yarn come with the base image.
# The base image's busybox lags Alpine's fixes (CVE-2026-124747 in 1.38.0-r9): upgraded here
# until Dependabot's digest carries it.
RUN apk upgrade --no-cache busybox busybox-binsh \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && adduser -S -u 1001 svc

WORKDIR /app
COPY --from=builder /runtime/package.json /runtime/package-lock.json ./
COPY --from=builder /runtime/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# The service's own files, beside dist: /.well-known/service reads its version from
# package.json (this one replaces the runtime's), /openapi.yaml is served from openapi.yaml.
COPY openapi.yaml package.json ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
USER svc

CMD ["node", "dist/index.js"]

# The other services of the realm, by name (workspace ADR 0014; Flect RFC-0023): in a
# compose file and in a Flect scope the service name is the host name. Set one to
# another address to change it.
ENV AUTH_SERVICE_URL=http://auth:3000 \
    ORG_SERVICE_URL=http://org:3000 \
    CUSTOMERS_SERVICE_URL=http://customers:3000 \
    INVOICE_SERVICE_URL=http://invoice:3000 \
    FOLDBASE_SERVICE_URL=http://foldbase:3001
