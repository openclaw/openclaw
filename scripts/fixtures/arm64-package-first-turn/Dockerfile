FROM docker.io/library/node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea
RUN test "$(uname -m)" = aarch64 \
 && test "$(node --version)" = v24.22.1 \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY candidate.tgz candidate.json attest-installed.mjs verify-fs-safe-native.mjs /input/
RUN node -e 'const f=require("fs"),c=require("crypto");const e=JSON.parse(f.readFileSync("/input/candidate.json"));if(c.createHash("sha256").update(f.readFileSync("/input/candidate.tgz")).digest("hex")!==e.tgzSha256)process.exit(1)' \
 && npm install --global --prefix /opt/consumer /input/candidate.tgz --no-fund --no-audit \
 && rm /input/candidate.tgz \
 && npm cache clean --force
ENV MALLOC_ARENA_MAX=2
USER 1000:1000
WORKDIR /opt/consumer/lib/node_modules/openclaw
RUN env -u NODE_PATH OPENCLAW_FS_SAFE_NATIVE_CONTRACT=required node /input/verify-fs-safe-native.mjs --package-root /opt/consumer/lib/node_modules/openclaw --mode require \
 && env -u NODE_PATH node /input/attest-installed.mjs \
 && env -u NODE_PATH node /opt/consumer/lib/node_modules/openclaw/openclaw.mjs --version \
 && env -u NODE_PATH node /opt/consumer/lib/node_modules/openclaw/openclaw.mjs --help >/dev/null
CMD ["node", "/opt/consumer/lib/node_modules/openclaw/openclaw.mjs", "--version"]
