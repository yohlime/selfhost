# Reusable Node.js-enabled OpenShell agent sandbox image.
# Phase 6A.2d.2: additive derivative of the existing verified Research image.
# Node.js is copied as a single pinned LTS runtime binary; no npm, npx, compiler
# toolchain, package-manager state, or network installer is added to the image.
#
# Build (rootless Podman; OPENSHELL_VERSION and tag from root .env):
#   podman build --build-arg OPENSHELL_VERSION=0.1.11 \
#     -t localhost/openshell-agent-sandbox:0.1.11-v1 \
#     openshell/image/agent-sandbox
#
# The baseline tag is intentionally local and immutable-by-policy; record its
# image ID before building and never overwrite it with this new image.

ARG OPENSHELL_VERSION
FROM localhost/openshell-research-sandbox:${OPENSHELL_VERSION} AS research-baseline

# Official Node.js 24.22.1 LTS ("Krypton") slim image. Digest pinned; matches
# the Node runtime base pinned by OpenClaw 2026.12.14. linux/amd64 node binary
# SHA-256: e32e2d16081cf644f88392934288086e7662529d0d43277c34f7aad2207cfafb.
# Only /usr/local/bin/node and its license file are copied into the final image.
FROM docker.io/library/node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS node-runtime

FROM research-baseline

# Temporarily switch to root only to install the runtime binary and license.
# Do not chown/chmod these copied files in a later RUN layer: modifying a
# copied 127 MB Node binary in a new overlay layer duplicates it (observed as a
# ~254 MB size increase). The pinned upstream files already have the desired
# root:root ownership and modes (node 0755, LICENSE 0644); verify them instead.
USER root
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/LICENSE /usr/local/share/doc/node/LICENSE
RUN test "$(stat -c '%u:%g %a' /usr/local/bin/node)" = "0:0 755" \
    && test "$(stat -c '%u:%g %a' /usr/local/share/doc/node/LICENSE)" = "0:0 644" \
    && node --version

# Preserve the existing sandbox user, working directory, and init command.
# The OpenShell supervisor replaces CMD at runtime when detached creation is
# supported, matching the baseline Research sandbox behavior.
USER 1000:1000
WORKDIR /sandbox
CMD ["sleep", "infinity"]
