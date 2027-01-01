# syntax=docker/dockerfile:1.28.0@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

RUN --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update -o Acquire::Retries=3 -o APT::Update::Error-Mode=any \
 && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates curl git

COPY install-sh-common/cli-verify.sh install-sh-common/version-parse.sh /usr/local/install-sh-common/
COPY install-sh-smoke/run.sh /usr/local/install-sh-smoke/run.sh
COPY verify-fs-safe-native.mjs /usr/local/install-sh-prebuilt/verify-fs-safe-native.mjs
COPY --chmod=755 install-sh-prebuilt/run.sh /usr/local/bin/openclaw-install-smoke
ENTRYPOINT ["/usr/local/bin/openclaw-install-smoke"]
