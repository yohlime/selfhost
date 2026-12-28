# syntax=docker/dockerfile:1
FROM golang:1.27-alpine AS build

ARG MINIFLUX_MCP_COMMIT=4129c17ba772f27146c99b439530faf18498b968
ARG MINIFLUX_MCP_VERSION=v0.9.1

RUN apk add --no-cache patch
WORKDIR /src
ADD https://codeload.github.com/tssujt/miniflux-mcp/tar.gz/${MINIFLUX_MCP_COMMIT} /tmp/src.tar.gz
RUN tar -xzf /tmp/src.tar.gz --strip-components=1 \
    && rm /tmp/src.tar.gz
COPY tools_allowlist.patch /tmp/tools_allowlist.patch
RUN patch -p1 < /tmp/tools_allowlist.patch \
    && rm /tmp/tools_allowlist.patch \
    && CGO_ENABLED=0 go build -trimpath \
       -ldflags="-s -w -X main.Version=${MINIFLUX_MCP_VERSION} -X main.Revision=${MINIFLUX_MCP_COMMIT}" \
       -o /out/miniflux-mcp .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates \
    && addgroup -S -g 1000 miniflux \
    && adduser -S -D -H -u 1000 -G miniflux miniflux
COPY --from=build /out/miniflux-mcp /usr/local/bin/miniflux-mcp
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/miniflux-mcp"]
