# Minimal Research sandbox image for OpenShell v0.1.11 / OpenClaw 2026.12.14.
# Built with the host's rootless Podman and referenced by image name, not a
# Dockerfile path. The OpenShell supervisor replaces CMD at runtime.
# Pinned Ubuntu 24.04 manifest-list digest (amd64/arm64).
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1

# Contract required by the OpenClaw OpenShell/SSH filesystem bridge:
# /bin/sh, sleep, python3, GNU stat/readlink/find, mkdir/mv/rm/rmdir.
# curl + CA roots are included only for the existing OpenAlex helper interface.
# No package manager, SSH server, container runtime, or diagnostics are added.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        coreutils \
        curl \
        findutils \
        python3 \
    && rm -rf /var/lib/apt/lists/*

# Ubuntu 24.04 already reserves UID/GID 1000 for its base `ubuntu` user.
# Use the numeric pair directly (validated by OpenShell policy) and create the
# contract paths without adding another account or package.
RUN install -d -o 1000 -g 1000 -m 0700 /home/node /sandbox /sandbox/workspace /sandbox/agent \
    && install -d -o root -g root -m 0755 /home/node/.config /home/node/.config/bin

# Preserve the existing helper interface at the same path used on the Gateway.
COPY openalex /home/node/.config/bin/openalex
RUN chown root:root /home/node/.config/bin/openalex \
    && chmod 0755 /home/node/.config/bin/openalex

WORKDIR /sandbox
USER 1000:1000
CMD ["sleep", "infinity"]
