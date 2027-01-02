import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

export async function startBuiltGateway(...args) {
  const entries = readdirSync("dist").filter(
    (name) =>
      /^server-[\w-]+\.mjs$/.test(name) &&
      readFileSync(join("dist", name), "utf8").includes("startGatewayServerLive"),
  );
  assert.equal(entries.length, 1, "Build the Gateway first");
  const { startGatewayServer } = await import(pathToFileURL(join("dist", entries[0])).href);
  return startGatewayServer(...args);
}

function stackCounts({ nodes, samples }, frames) {
  const hits = Object.fromEntries(frames.map((key) => [key, 0]));
  const names = new Map(nodes.map((n) => [n.id, n.callFrame.functionName]));
  const parents = new Map(nodes.flatMap((n) => (n.children ?? []).map((id) => [id, n.id])));
  for (let id of samples) {
    const seen = new Set();
    while (id) {
      const name = names.get(id);
      if (Object.hasOwn(hits, name) && !seen.has(name)) {
        hits[name]++;
        seen.add(name);
      }
      id = parents.get(id);
    }
  }
  return { samples: samples.length, hits };
}

function reportFailure(phase, error) {
  const message = error instanceof Error ? error.message : "";
  let cause = error instanceof Error ? error.constructor.name : "unknown error";
  if (message.includes("protocol.generated")) {
    cause = "Missing Gateway validators. Run pnpm gateway:validators:gen";
  } else if (error?.path === "dist" || message.startsWith("Build the Gateway first")) {
    cause = "Build the Gateway first";
  } else if (error?.code && /^(?:ERR_[A-Z_]+|ENOENT|EACCES|EADDRINUSE)$/.test(error.code)) {
    cause = error.code;
  }
  const location =
    error instanceof Error &&
    error.stack?.match(/[/\\]scripts[/\\]perf[/\\]([\w-]+\.mjs:\d+:\d+)/)?.[1];
  if (location) {
    cause += ` at ${location}`;
  }
  process.send({ failure: `Gateway ${phase} failed: ${cause}` }, () => process.exit(1));
}

async function serve({ start, frames, instrument }) {
  const {
    OPENCLAW_PROFILE: profile,
    OPENCLAW_GATEWAY_PORT: port,
    OPENCLAW_LAUNCHD_LABEL: label,
  } = process.env;
  assert(
    profile?.startsWith("rpc-probe-") &&
      label === "local." + profile &&
      Number(port) > 1024 &&
      port !== "18789",
  );
  assert.equal(process.env.OPENCLAW_STATE_DIR, join(process.env.HOME, "state"));
  assert.equal(process.env.OPENCLAW_CONFIG_PATH, join(process.env.HOME, "openclaw.json"));
  const server = await start(Number(port), { bind: "loopback", controlUiEnabled: false });
  let finish;
  async function handleMessage(mode) {
    if (mode === "close") {
      await server.close();
      process.send("closed", () => process.exit(0));
      return;
    }
    if (mode === "collect") {
      global.gc();
      global.gc();
      const { heapUsed, rss } = process.memoryUsage();
      process.send({ heapUsed, rss });
      return;
    }
    if (mode === "end") {
      process.send(await finish());
      return;
    }
    const session = new Session();
    if (mode === "heap") {
      await startCollectedHeapSampling(session, 16384);
    }
    if (mode === "profile") {
      session.connect();
      await session.post("Profiler.enable");
      await session.post("Profiler.setSamplingInterval", { interval: 250 });
      await session.post("Profiler.start");
    }
    const restore = mode === "count" ? instrument() : undefined;
    const before = process.memoryUsage().heapUsed;
    const t = process.threadCpuUsage(),
      p = process.cpuUsage();
    finish = async () => {
      const ms = ({ user, system }) => (user + system) / 1000;
      const metrics = {
        mainMs: ms(process.threadCpuUsage(t)),
        cpuMs: ms(process.cpuUsage(p)),
        rss: process.memoryUsage.rss(),
        heapDelta: process.memoryUsage().heapUsed - before,
      };
      if (restore) {
        Object.assign(metrics, restore());
      }
      if (mode === "heap") {
        const { profile: heap } = await session.post("HeapProfiler.stopSampling");
        metrics.sampledBytes = sumSampledHeapBytes(heap.head);
        session.disconnect();
      }
      if (mode === "profile") {
        const { profile: cpu } = await session.post("Profiler.stop");
        Object.assign(metrics, stackCounts(cpu, frames));
        session.disconnect();
      }
      return metrics;
    };
    process.send("ok");
  }
  process.on("message", (mode) => {
    const phase =
      mode === "close" ? "shutdown" : typeof mode === "string" ? `sampling (${mode})` : "sampling";
    void handleMessage(mode).catch(reportFailure.bind(null, phase));
  });
  process.send("ready");
}

async function clientRun(root, probe) {
  const { getFreePort } = await import("../lib/gateway-bench-probes.ts");
  const { BASE_GATEWAY_BENCH_CONFIG: base, createGatewayBenchEnv } =
    await import("../lib/gateway-bench-runtime.ts");
  const profile = "rpc-probe-" + randomUUID(),
    token = randomUUID(),
    port = await getFreePort();
  const file = join(root, "openclaw.json"),
    workspace = join(root, "workspace");
  mkdirSync(workspace);
  const env = createGatewayBenchEnv(root, file, {
    startupTrace: false,
    caseEnv: {
      TMPDIR: root,
      OPENCLAW_TEST_NO_SERVICE: "1",
      OPENCLAW_SKIP_TELEMETRY: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_PROFILE: profile,
      OPENCLAW_LAUNCHD_LABEL: "local." + profile,
      OPENCLAW_SYSTEMD_UNIT: "local-" + profile + ".service",
      OPENCLAW_GATEWAY_PORT: String(port),
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_HEARTBEAT: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
      OPENCLAW_SKIP_DISCOVERY: "1",
      OPENCLAW_SKIP_UPDATE_CHECK: "1",
      OPENCLAW_DISABLE_AUTO_UPDATE: "1",
    },
  });
  writeFileSync(
    file,
    JSON.stringify({
      ...base,
      gateway: { ...base.gateway, port, auth: { mode: "token", token } },
      logging: { level: "warn", file: join(root, "gateway.log") },
      cron: { enabled: false },
      plugins: { allow: ["openai"], slots: { memory: "none" } },
      tools: { allow: ["read"], fs: { workspaceOnly: true } },
      agents: { defaults: { workspace, maxConcurrent: 1, skipBootstrap: true } },
    }),
    { mode: 0o600 },
  );

  const child = fork(process.argv[1], ["--foreground-probe", ...(probe.built ? ["--built"] : [])], {
    env,
    execArgv: ["--expose-gc", ...(probe.built ? [] : ["--import", "./scripts/tsx.mjs"])],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  let client, rows, shutdown;
  let clientStopFailed = false;
  let exitCode, signal;
  try {
    process.env = env;
    async function send(cmd) {
      const reply = once(child, "message", { signal: AbortSignal.timeout(90000) });
      if (cmd) {
        child.send(cmd);
      }
      const [value] = await Promise.race([
        reply,
        closed.then(() => {
          throw new Error("Gateway exited before sample completed");
        }),
      ]);
      if (value?.failure) {
        throw new Error(value.failure);
      }
      return value;
    }
    assert.equal(await send(), "ready");
    const { GatewayClient } = await import("../../src/gateway/client.ts");
    const { readBuildIdFromBuildInfoForModuleUrl } = await import("../../src/version.ts");
    const ready = Promise.withResolvers();
    client = new GatewayClient({
      url: "ws://127.0.0.1:" + port,
      origin: "http://127.0.0.1:" + port,
      token,
      clientName: "openclaw-control-ui",
      clientBuildId: probe.built
        ? (readBuildIdFromBuildInfoForModuleUrl(pathToFileURL("dist/entry.js").href) ?? undefined)
        : undefined,
      mode: "webchat",
      platform: "web",
      scopes: ["operator.admin"],
      requestTimeoutMs: 60000,
      onHelloOk: ready.resolve,
      onConnectError: ready.reject,
    });
    client.start();
    await Promise.race([
      ready.promise,
      delay(30000, null, { ref: false }).then(() => {
        throw new Error("WebSocket timeout");
      }),
    ]);
    async function sample(label, work, mode = "time") {
      assert.equal(await send(mode), "ok");
      const start = performance.now();
      const value = await work();
      const wallMs = performance.now() - start;
      const row = { label, wallMs, ...(await send("end")), load: loadavg()[0] };
      return { value, row };
    }
    const idle = async (label, duration = 500) => (await sample(label, () => delay(duration))).row;
    const collect = async (label) => ({ label, ...(await send("collect")), load: loadavg()[0] });
    rows = await probe.measure({ client, sample, idle, collect, root });
  } finally {
    try {
      await client?.stopAndWait({ timeoutMs: 5000 });
    } catch {
      clientStopFailed = true;
    }
    if (child.connected) {
      child.once("message", (reply) => {
        shutdown = reply;
      });
      child.send("close", () => {});
    }
    const timeout = setTimeout(() => child.kill("SIGKILL"), 25000);
    try {
      [exitCode, signal] = await closed;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (shutdown?.failure) {
    throw new Error(shutdown.failure);
  }
  if (exitCode !== 0) {
    throw new Error(`Gateway cleanup failed (${signal ?? exitCode})`);
  }
  if (shutdown !== "closed") {
    throw new Error("Gateway exited without confirming shutdown");
  }
  if (clientStopFailed) {
    throw new Error("Gateway client shutdown failed");
  }
  return rows;
}

export async function measureGatewayRpc(probe) {
  if (process.send && process.argv[2] === "--foreground-probe") {
    await serve(probe).catch(reportFailure.bind(null, "startup"));
    return;
  }
  const originalEnv = process.env;
  const root = mkdtempSync(join(tmpdir(), "openclaw-rpc-"));
  let rows;
  try {
    rows = await clientRun(root, probe);
  } finally {
    process.env = originalEnv;
    rmSync(root, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ node: process.version, rows }));
}
