FROM node:22-bookworm-slim AS build
ARG LONGMEMORY_COMMIT=5b9f21dec1a8cb730e6cca0646cedec93f1d082f
WORKDIR /src
RUN corepack enable
ADD https://codeload.github.com/CaviraOSS/LongMemory/tar.gz/${LONGMEMORY_COMMIT} /tmp/longmemory.tar.gz
RUN tar -xzf /tmp/longmemory.tar.gz --strip-components=1 -C /src \
    && mkdir -p /workspace/apps/vscode-extension /workspace/integrations/n8n-nodes-longmemory \
    && cp package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json README.md CHANGELOG.md LICENSE /workspace/ \
    && cp apps/vscode-extension/package.json /workspace/apps/vscode-extension/package.json \
    && cp integrations/n8n-nodes-longmemory/package.json /workspace/integrations/n8n-nodes-longmemory/package.json \
    && cp -R src docs /workspace/ \
    && rm -f /tmp/longmemory.tar.gz

WORKDIR /workspace
RUN pnpm install --frozen-lockfile
RUN pnpm build && mkdir -p /tmp/package && pnpm pack --pack-destination /tmp/package

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    LONGMEMORY_HOST=0.0.0.0 \
    LONGMEMORY_DB_PATH=/data/longmemory.db \
    LONGMEMORY_MCP_HTTP=true
WORKDIR /app
RUN groupadd --system longmemory \
    && useradd --system --gid longmemory --home /app longmemory \
    && mkdir -p /data \
    && chown longmemory:longmemory /data
COPY --from=build /tmp/package/*.tgz /tmp/longmemory.tgz
RUN npm install --omit=dev /tmp/longmemory.tgz && rm /tmp/longmemory.tgz
USER longmemory
VOLUME ["/data"]
EXPOSE 7331
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "const p=process.env.LONGMEMORY_PORT||process.env.PORT||7331;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["./node_modules/.bin/longmemory", "serve", "--mcp-http"]
