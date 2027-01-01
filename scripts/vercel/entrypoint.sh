#!/bin/sh
set -eu

if [ -z "${OPENCLAW_GATEWAY_TOKEN:-}" ]; then
  echo "vercel-entrypoint: OPENCLAW_GATEWAY_TOKEN is required. Add a long random value in the Vercel project's environment variables." >&2
  exit 1
fi

# Vercel routes traffic to the port named by PORT (80 by default). The Gateway
# reads OPENCLAW_GATEWAY_PORT, so keep the two aligned for this process.
PORT="${PORT:-${OPENCLAW_GATEWAY_PORT:-80}}"
export OPENCLAW_GATEWAY_PORT="$PORT"

STATE_DIR="${OPENCLAW_STATE_DIR:-/home/node/.openclaw}"
mkdir -p "$STATE_DIR/workspace" "$STATE_DIR/agents/main/sessions"

node --input-type=module <<'NODE'
import fs from "node:fs";
import path from "node:path";

const stateDir = process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw";
const port = Number(process.env.PORT || process.env.OPENCLAW_GATEWAY_PORT || 80);
const token = (process.env.OPENCLAW_GATEWAY_TOKEN || "").trim();
if (!token) {
  throw new Error("OPENCLAW_GATEWAY_TOKEN is required.");
}

const normalizeHost = (raw) => (raw || "").trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
const vercelHosts = [
  process.env.VERCEL_PROJECT_PRODUCTION_URL,
  process.env.VERCEL_BRANCH_URL,
  process.env.VERCEL_URL,
]
  .map(normalizeHost)
  .filter(Boolean);

const extraOrigins = (process.env.OPENCLAW_VERCEL_ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

// Allow the Control UI from this project's Vercel URLs: the production domain,
// preview branch URL, and unique deployment URL. Extra origins, such as a
// custom domain, can be added in OPENCLAW_VERCEL_ALLOWED_ORIGINS.
const origins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
for (const host of vercelHosts) {
  origins.add(`https://${host}`);
}
for (const origin of extraOrigins) {
  origins.add(origin);
}

if (![...origins].some((origin) => origin.startsWith("https://"))) {
  throw new Error(
    "No Vercel URL found. Enable System Environment Variables in the project's Environment Variables settings, or set OPENCLAW_VERCEL_ALLOWED_ORIGINS to your https origin.",
  );
}

const defaultModel = (process.env.OPENCLAW_DEFAULT_MODEL || "").trim();
const config = {
  gateway: {
    mode: "local",
    bind: "lan",
    port,
    auth: { mode: "token", token },
    // Vercel's function router reaches the container over loopback and
    // rebuilds X-Forwarded-* headers with the real client address.
    trustedProxies: ["127.0.0.1", "::1"],
    controlUi: { allowedOrigins: [...origins] },
  },
  ...(defaultModel
    ? { agents: { defaults: { model: { primary: defaultModel } } } }
    : {}),
};

fs.mkdirSync(stateDir, { recursive: true });
const configPath = process.env.OPENCLAW_CONFIG_PATH || path.join(stateDir, "openclaw.json");
fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
console.log(
  `[vercel-entrypoint] wrote ${configPath} for port ${port}; allowed https origins: ${[...origins]
    .filter((origin) => origin.startsWith("https://"))
    .join(", ")}${defaultModel ? `; default model: ${defaultModel}` : ""}`,
);
NODE

"$@" &
GATEWAY_PID=$!

# First-owner helper for a single-owner demo with no shell on Vercel. The first
# device that signs in with the gateway token is approved on the Gateway host
# by running the supported `openclaw devices` CLI over loopback. Once one device
# is paired, this helper stops; later devices need approval in the Control UI
# under Settings -> Devices, the same as on any other Gateway.
node --input-type=module <<'NODE' &
import { spawnSync } from "node:child_process";

const port = Number(process.env.PORT || process.env.OPENCLAW_GATEWAY_PORT || 80);
const token = (process.env.OPENCLAW_GATEWAY_TOKEN || "").trim();
const gatewayUrl = `ws://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function healthy() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    return response.ok;
  } catch {
    return false;
  }
}

function cli(args, timeout = 15_000) {
  return spawnSync(process.execPath, ["openclaw.mjs", ...args], {
    encoding: "utf8",
    timeout,
    env: process.env,
  });
}

function parseJson(output) {
  const raw = (output || "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

for (let attempt = 0; attempt < 90; attempt += 1) {
  if (await healthy()) {
    break;
  }
  await sleep(1000);
}

for (let attempt = 0; attempt < 60; attempt += 1) {
  const list = cli(["devices", "list", "--json", "--url", gatewayUrl, "--token", token]);
  const payload = list.status === 0 ? parseJson(list.stdout) : null;
  const paired = Array.isArray(payload?.paired) ? payload.paired : [];
  const pending = Array.isArray(payload?.pending) ? payload.pending : [];

  if (paired.length > 0) {
    console.log(
      "[vercel-entrypoint] first device is paired; automatic first-owner approval stopped. Manage later devices in the Control UI under Settings -> Devices.",
    );
    break;
  }

  const requestId = pending[0]?.requestId;
  if (typeof requestId === "string" && requestId) {
    const approve = cli([
      "devices",
      "approve",
      requestId,
      "--url",
      gatewayUrl,
      "--token",
      token,
    ]);
    if (approve.status === 0) {
      console.log(
        "[vercel-entrypoint] approved the first device as owner. Later devices need approval in the Control UI under Settings -> Devices.",
      );
      break;
    }
  }
  await sleep(5000);
}
NODE
HELPER_PID=$!

# Forward Vercel's SIGTERM so the Gateway and helper stop cleanly when the
# instance scales down.
trap 'kill -TERM "$GATEWAY_PID" "$HELPER_PID" 2>/dev/null || true' TERM INT

wait "$GATEWAY_PID"
