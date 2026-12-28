# Minimal reproducible extension of the pinned OpenClaw image.
# Adds only the pinned OpenShell CLI (static musl binary, SHA-256 verified from
# the official GitHub release asset) and a tiny wrapper that keeps OpenClaw's
# OpenShell CLI registration inside the read-only /etc/openclaw-openshell mount.
# OpenSSH client is already present in the upstream runtime image.
#
# Build: docker compose build openclaw-gateway (versions come from root .env)

ARG OPENCLAW_BASE_IMAGE
ARG OPENSHELL_VERSION
ARG OPENSHELL_CLI_SHA256

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS openshell-fetch

ARG OPENSHELL_VERSION
ARG OPENSHELL_CLI_SHA256

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tar \
    && rm -rf /var/lib/apt/lists/*

# x86_64 host target for this deployment. For arm64 hosts, switch the asset
# filename and verify against the official openshell-checksums-sha256.txt.
RUN set -eu; \
    curl -fsSL -o /tmp/openshell.tgz \
      "https://github.com/ai-openshell/openshell/releases/download/v${OPENSHELL_VERSION}/openshell-x86_64-unknown-linux-musl.tar.gz"; \
    echo "${OPENSHELL_CLI_SHA256}  /tmp/openshell.tgz" | sha256sum -c -; \
    tar -xzf /tmp/openshell.tgz -C /tmp openshell; \
    install -o root -g root -m 0755 /tmp/openshell /usr/local/bin/openshell; \
    rm -f /tmp/openshell /tmp/openshell.tgz; \
    /usr/local/bin/openshell --version

FROM ${OPENCLAW_BASE_IMAGE}

COPY --from=openshell-fetch /usr/local/bin/openshell /usr/local/bin/openshell
COPY openshell-openclaw /usr/local/bin/openshell-openclaw
# The pinned OpenClaw runtime image runs as non-root `node`; temporarily switch
# to root to set final ownership/modes, then restore the runtime user.
USER root
RUN chown root:root /usr/local/bin/openshell /usr/local/bin/openshell-openclaw \
    && chmod 0755 /usr/local/bin/openshell /usr/local/bin/openshell-openclaw
USER node
