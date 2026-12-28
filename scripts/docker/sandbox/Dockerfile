FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS node-runtime
FROM debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f

ENV DEBIAN_FRONTEND=noninteractive

RUN --mount=type=cache,id=openclaw-sandbox-trixie-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=openclaw-sandbox-trixie-apt-lists,target=/var/lib/apt,sharing=locked \
  apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    libatomic1 \
    libstdc++6 \
    python3 \
    ripgrep

# Leave system bin directories to derivatives. Debian login shells rebuild PATH from /etc/profile.
ENV PATH="${PATH}:/usr/lib/openclaw-sandbox/bin"
COPY --from=node-runtime /usr/local/bin/node /usr/lib/openclaw-sandbox/bin/node
COPY extensions/codex/guest-http/ /usr/lib/openclaw-sandbox/codex-http-v1/

RUN printf '%s\n' 'export PATH="$PATH:/usr/lib/openclaw-sandbox/bin"' > /etc/profile.d/openclaw-sandbox-node.sh \
  && useradd --create-home --shell /bin/bash sandbox
USER sandbox
WORKDIR /home/sandbox

CMD ["sleep", "infinity"]
