import { setTimeout as delay } from "node:timers/promises";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";

const [provider, id] = process.argv.slice(2);
if (
  process.argv.length !== 4 ||
  !["aws", "azure", "hetzner"].includes(provider) ||
  !/^cbx_[0-9a-f]{12}$/u.test(id)
) {
  throw new Error("Usage: direct-portal.mjs <aws|azure|hetzner> <canonical lease ID>");
}
const target = ["--provider", provider, "--id", id];
const cwd = process.cwd();
const absent = Symbol("absent lease");
const owner = new AbortController();
const { signal } = owner;
const stop = () => owner.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const run = (args, options) =>
  runCommandWithTimeout(["crabbox", ...args], {
    cwd,
    signal,
    killProcessTree: true,
    requireProcessTreeExtinction: true,
    ...options,
  });
async function read(...args) {
  const r = await run([...args, "--json"], {
    timeoutMs: resolveTimeoutMs("plugin.crabbox.portal.read", 30_000),
    maxOutputBytes: 1024 * 1024,
    terminateOnOutputLimit: true,
  });
  if (r.termination === "exit" && r.code === 0) {
    try {
      return JSON.parse(r.stdout);
    } catch {
      throw new Error(`Crabbox ${args[0]} returned invalid JSON.`);
    }
  }
  const missing = `coordinator GET /v1/leases/${id}?providerMetadata=authoritative: http 404: {"error":"not_found"}`;
  if (args[0] === "inspect" && r.termination === "exit" && r.stderr.trim() === missing) {
    return absent;
  }
  throw new Error(`Crabbox ${args[0]} did not return a complete result.`);
}

const { claims } = await read("claims", "list");
if (!claims.some((c) => c.leaseId === id && c.provider === provider && c.repoRoot === cwd)) {
  throw new Error("Run from the checkout root that already claims this lease.");
}
const who = await read("whoami");
const rows = (await read("list", "--provider", provider)).filter(
  (r) => r.id === id && r.provider === provider,
);
const row = rows[0];
if (
  rows.length !== 1 ||
  !who.owner ||
  row.owner !== who.owner ||
  row.org !== who.org ||
  row.state !== "active" ||
  row.desktop !== true ||
  (row.lifecycle ?? "managed") !== "managed" ||
  row.runtimeAdapterID ||
  row.runtimeAdapterWorkspaceID
) {
  throw new Error("No matching active, owner-managed desktop lease.");
}
const ttl = Math.min(row.ttlSeconds, row.leasePolicy?.maxTTLSeconds);
const timeoutMs = Date.parse(row.createdAt) + ttl * 1000 - Date.now();
if (!(ttl > 0 && Number.isSafeInteger(timeoutMs) && timeoutMs > 0)) {
  throw new Error("The broker did not confirm a remaining total lease lifetime.");
}
async function observeRelease() {
  while (!signal.aborted) {
    await delay(30_000, undefined, { signal }).catch(() => {});
    if (signal.aborted) {
      return;
    }
    const seen = await read("inspect", ...target).catch(() => undefined);
    if (
      seen === absent ||
      (seen?.id === id &&
        seen.provider === provider &&
        ["released", "expired", "failed"].includes(seen.state))
    ) {
      stop();
    }
  }
}
const observer = observeRelease();
try {
  const bridge = await run(["webvnc", ...target, "--redact-credentials=true"], {
    timeoutMs,
    outputCapture: "discard",
    onOutputChunk: (bytes, stream) => {
      process[stream].write(bytes);
    },
  });
  if (bridge.cleanup === "uncertain") {
    throw new Error("Could not confirm WebVNC stopped.");
  }
  if (bridge.termination === "timeout") {
    console.log("Portal closed: the total lease lifetime elapsed.");
  } else {
    process.exitCode = bridge.code ?? 1;
  }
} finally {
  stop();
  await observer;
}
