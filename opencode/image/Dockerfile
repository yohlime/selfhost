FROM ghcr.io/anomalyco/opencode:2.6.3

USER root

# Pinned glibc 2.35 runtime for the glibc-linked browse binary.
# The OpenCode base image is Alpine/musl, so browse cannot execute without it.
RUN wget -q -O /tmp/glibc.apk \
      https://github.com/sgerrand/alpine-pkg-glibc/releases/download/2.35-r1/glibc-2.35-r1.apk \
 && apk add --no-cache --allow-untrusted /tmp/glibc.apk \
 && mkdir -p /lib64 \
 && ln -sf /usr/glibc-compat/lib/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2 \
 && rm -f /tmp/glibc.apk

COPY browse /usr/local/bin/browse
RUN chmod 755 /usr/local/bin/browse

USER 1000:1000
