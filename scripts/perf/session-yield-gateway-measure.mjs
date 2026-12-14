/**
 * git show <base>:src/gateway/session-yield-sweep.ts > .local/baseline.ts
 * node --import ./scripts/tsx.mjs scripts/perf/session-yield-gateway-measure.mjs --root .local/yield-run --baseline .local/baseline.ts
 * The isolated Gateway shares startup, background work and transport. Alternate only the
 * sweep called by its registered minute callback; run it directly to omit idle time.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    baseline: { type: "string" },
    sessions: { type: "string", default: "5000" },
    profile: { type: "boolean" },
    samples: { type: "string", default: "300" },
  },
});
const count = Number(values.sessions),
  samples = Number(values.samples);
assert(
  values.root &&
    values.baseline &&
    Number.isSafeInteger(count) &&
    count > 1 &&
    Number.isSafeInteger(samples) &&
    samples > 0,
);
const root = path.resolve(values.root);
mkdirSync(root, { mode: 0o700 });
for (const name of ["home", "tmp", "workspace"]) {
  mkdirSync(path.join(root, name));
}
const configPath = path.join(root, "openclaw.json");
const port = await getFreePort();
const origin = `http://127.0.0.1:${port}`;
writeFileSync(
  configPath,
  JSON.stringify({
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      controlUi: { enabled: false, allowedOrigins: [origin] },
    },
    agents: {
      defaults: { model: { primary: "synthetic/model" } },
      entries: { main: { workspace: path.join(root, "workspace") } },
    },
    session: { maintenance: { maxEntries: count + 50 } },
    plugins: { enabled: false },
    cron: { enabled: false },
  }),
);
process.env = createGatewayBenchEnv(path.join(root, "home"), configPath, {
  startupTrace: false,
  caseEnv: {
    TMPDIR: path.join(root, "tmp"),
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  },
});
const target = new URL("../../src/gateway/session-yield-sweep.ts", import.meta.url).href;
registerHooks({
  load(url, context, next) {
    if (url === target) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
   import {sweepUnreachableSessionYields as before} from "${target}?before";
   import {sweepUnreachableSessionYields as after} from "${target}?after";
   export let sweepUnreachableSessionYields=before;
   export function select(candidate){sweepUnreachableSessionYields=candidate?after:before;}
 `,
      };
    }
    if (url === `${target}?before` || url === `${target}?after`) {
      return {
        format: "module-typescript",
        shortCircuit: true,
        source: readFileSync(url.endsWith("?before") ? values.baseline : new URL(target), "utf8"),
      };
    }
    return next(url, context);
  },
});
const owner = await import("../../src/state/openclaw-agent-db.ts");
const scope = { agentId: "main" };
const start = Date.now();
owner.openOpenClawAgentDatabase(scope);
owner.runOpenClawAgentWriteTransaction(({ db }) => {
  const insert = db.prepare(
    "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at,entry_valid) VALUES(?,?,?,?,1)",
  );
  for (let i = 0; i < count; i++) {
    const sessionId = `synthetic-${i}`,
      updatedAt = start - i;
    insert.run(
      `agent:main:${sessionId}`,
      sessionId,
      JSON.stringify({ sessionId, updatedAt }),
      updatedAt,
    );
  }
}, scope);
await owner.closeOpenClawAgentDatabasesAsync();
const { GatewayScheduler } = await import("../../src/infra/gateway-scheduler.ts");
const { getSessionRowSelectionMetrics } = await import("../../src/infra/gateway-work-metrics.ts");
const { replaceSessionEntry } = await import("../../src/config/sessions/session-accessor.ts");
const { startGatewayServer } = await import("../../src/gateway/server.ts");
const { GatewayClient } = await import("../../src/gateway/client.ts");
const registered = Promise.withResolvers();
const { value: scopeFor } = Object.getOwnPropertyDescriptor(GatewayScheduler.prototype, "scope");
GatewayScheduler.prototype.scope = function () {
  const owned = scopeFor.call(this);
  const schedule = owned.schedule;
  owned.schedule = (job) => {
    const scheduled = schedule(job);
    if (job.id === "maintenance:dedupe") {
      registered.resolve(scheduled.stop().then(() => job.run));
    }
    return scheduled;
  };
  return owned;
};
const boot = performance.now();
const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
const ready = Promise.withResolvers();
const peer = new GatewayClient({
  url: `ws://127.0.0.1:${port}`,
  origin,
  clientName: "openclaw-control-ui",
  mode: "webchat",
  platform: "web",
  instanceId: "synthetic-sweep",
  scopes: ["operator.admin"],
  requestTimeoutMs: 30000,
  onHelloOk: () => ready.resolve(),
  onConnectError: ready.reject,
});
const rows = () =>
  getSessionRowSelectionMetrics()
    .selections.filter(
      (x) => x.task === "other" && (x.kind === "broad" || x.kind === "running-candidate"),
    )
    .reduce((n, x) => n + x.rows, 0);
try {
  peer.start();
  await ready.promise;
  const bootMs = performance.now() - boot;
  const run = await Promise.race([
    registered.promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("maintenance not registered")), 60000).unref();
    }),
  ]);
  const { select } = await import(target);
  GatewayScheduler.prototype.scope = scopeFor;
  const profiler = values.profile ? new Session() : undefined;
  if (profiler) {
    profiler.connect();
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.start");
  }
  const results = [];
  const sessionId = "synthetic-0";
  const sessionKey = `agent:main:${sessionId}`;
  for (let i = 0; i < samples + 10; i++) {
    for (const arm of i % 2 ? [1, 0] : [0, 1]) {
      select(arm === 1);
      for (const mode of ["changed", "idle"]) {
        const write = performance.now();
        if (mode === "changed") {
          await replaceSessionEntry(
            { ...scope, sessionKey, sessionId },
            { sessionId, updatedAt: start + results.length + 1 },
          );
        }
        const writeMs = performance.now() - write;
        await nextTurn();
        const before = rows();
        const rpcStart = performance.now();
        const rpc = peer
          .request("health", { probe: false })
          .then(() => performance.now() - rpcStart);
        const tick = nextTurn().then(() => performance.now() - rpcStart);
        const cpu = process.cpuUsage(),
          thread = process.threadCpuUsage();
        const t = performance.now();
        await run();
        const elapsedMs = performance.now() - t;
        const used = process.cpuUsage(cpu),
          main = process.threadCpuUsage(thread);
        const selected = rows() - before;
        const loopMs = await tick,
          rpcMs = await rpc;
        const { rss, heapUsed } = process.memoryUsage();
        results.push({
          arm,
          mode,
          i,
          writeMs,
          selected,
          elapsedMs,
          loopMs,
          rpcMs,
          cpuMs: (used.user + used.system) / 1000,
          mainMs: (main.user + main.system) / 1000,
          rss,
          heapUsed,
        });
      }
    }
  }
  if (profiler) {
    const { profile } = await profiler.post("Profiler.stop");
    profiler.disconnect();
    writeFileSync(path.join(root, "sweep.cpuprofile"), JSON.stringify(profile));
  }
  assert(results.some((x) => x.arm === 0 && x.selected >= count));
  assert(results.some((x) => x.arm === 1 && x.selected >= count));
  for (const row of results.slice(40)) {
    assert.equal(row.selected, row.mode === "changed" && row.arm === 0 ? count : 0);
  }
  writeFileSync(
    path.join(root, "results.json"),
    JSON.stringify({ node: process.version, count, bootMs, load: loadavg(), results }, null, 2),
  );
} finally {
  GatewayScheduler.prototype.scope = scopeFor;
  peer.stop();
  await server.close({ reason: "synthetic maintenance benchmark complete" });
}
