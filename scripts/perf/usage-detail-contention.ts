import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapSpaceStatistics } from "node:v8";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";

const chatCount = 10;
const largeSession = "usage-detail-fixture";
const sessionKey = (id: string) => `agent:main:${id}`;
const chatIds = Array.from({ length: chatCount }, (_, index) => `other-chat-${index}`);

async function drive(port: number) {
  const { GatewayClient } = await import("../../src/gateway/client.js");
  const clients = [...chatIds, largeSession].map((instanceId) => {
    const ready = Promise.withResolvers<void>();
    const peer = new GatewayClient({
      url: `ws://127.0.0.1:${port}`,
      clientName: "cli",
      mode: "cli",
      token: "synthetic-usage-detail-fixture",
      sharedStateMode: "read-only",
      platform: "web",
      deviceIdentity: null,
      instanceId,
      scopes: ["operator.admin"],
      requestTimeoutMs: 300_000,
      onHelloOk: () => ready.resolve(),
      onConnectError: ready.reject,
    });
    peer.start();
    return { peer, ready: ready.promise };
  });
  try {
    await Promise.all(clients.map(({ ready }) => ready));
    const history = async (index: number) => {
      const started = performance.now();
      const reply = await clients[index]!.peer.request<{ messages: unknown[] }>("chat.history", {
        sessionKey: sessionKey(chatIds[index]!),
        limit: 10,
      });
      assert(reply.messages.length > 0);
      return performance.now() - started;
    };
    await Promise.all(chatIds.map((_, index) => history(index)));
    parentPort!.postMessage({ phase: "ready" }, []);
    const historyOnlyMs = await new Promise<number>((resolve) => {
      parentPort!.once("message", resolve);
    });
    const usage = clients.at(-1)!.peer;
    const start = performance.now();
    let outstanding = historyOnlyMs ? 1 : 2;
    const slowChats: { startedMs: number; elapsedMs: number }[] = [];
    const details = historyOnlyMs
      ? delay(historyOnlyMs).then(() => {
          outstanding = 0;
          return [];
        })
      : Promise.all(
          ["logs", "timeseries"].map(async (kind) => {
            const started = performance.now();
            try {
              const reply = await usage.request(`sessions.usage.${kind}`, {
                key: sessionKey(largeSession),
                ...(kind === "logs" ? { limit: 1000 } : {}),
              });
              const json = JSON.stringify(reply);
              return {
                kind,
                ms: performance.now() - started,
                bytes: Buffer.byteLength(json),
                hash: hash("sha256", json),
              };
            } catch (error) {
              return { kind, ms: performance.now() - started, error: String(error) };
            } finally {
              outstanding -= 1;
            }
          }),
        );
    let whileBothPending = 0;
    const samples = (
      await Promise.all(
        chatIds.map(async (_, index) => {
          await delay(25);
          const elapsed: number[] = [];
          for (;;) {
            const startedMs = performance.now() - start;
            const elapsedMs = await history(index);
            elapsed.push(elapsedMs);
            if (elapsedMs > 250) {
              slowChats.push({ startedMs, elapsedMs });
            }
            if (outstanding === 2) {
              whileBothPending += 1;
            }
            if (outstanding === 0) {
              break;
            }
            await delay(100);
          }
          return elapsed;
        }),
      )
    )
      .flat()
      .toSorted((a, b) => a - b);
    parentPort!.postMessage(
      {
        phase: "done" as const,
        details: await details,
        chat: {
          samples: samples.length,
          whileBothPending,
          p50: samples[Math.ceil(samples.length * 0.5) - 1],
          p99: samples[Math.ceil(samples.length * 0.99) - 1],
          slowest: slowChats.toSorted((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 15),
        },
      },
      [],
    );
  } finally {
    for (const { peer } of clients) {
      peer.stop();
    }
  }
}

type DriverResult = {
  phase: "done";
  details: Array<{ kind: string; error?: string }>;
  chat: { samples: number; whileBothPending: number; p50: number; p99: number };
};

async function measure() {
  const { values } = parseArgs({
    options: {
      "state-dir": { type: "string" },
      events: { type: "string", default: "300000" },
      "tool-bytes": { type: "string", default: "4096" },
      "retain-ms": { type: "string", default: "300000" },
      "history-only-ms": { type: "string", default: "0" },
      "resource-profile": { type: "string", default: "standard" },
      check: { type: "boolean" },
    },
  });
  const events = Number(values.events);
  const toolBytes = Number(values["tool-bytes"]);
  const retainMs = Number(values["retain-ms"]);
  const historyOnlyMs = Number(values["history-only-ms"]);
  const profile = values["resource-profile"];
  assert(values["state-dir"] && global.gc && Number.isSafeInteger(events) && events > 1);
  assert(Number.isSafeInteger(toolBytes) && toolBytes >= 0 && events * toolBytes <= 4 * 1024 ** 3);
  assert(Number.isSafeInteger(retainMs) && retainMs >= 0);
  assert(Number.isSafeInteger(historyOnlyMs) && historyOnlyMs >= 0);
  assert(!values.check || historyOnlyMs === 0);
  assert(profile === "lean" || profile === "standard");
  const directory = path.resolve(values["state-dir"]);
  mkdirSync(directory);
  for (const name of ["home", "workspace", "tmp"]) {
    mkdirSync(path.join(directory, name));
  }
  const port = await getFreePort();
  const configPath = path.join(directory, "openclaw.json");
  const config: OpenClawConfig = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      auth: { mode: "token" as const, token: "synthetic-usage-detail-fixture" },
      resources: { profile },
    },
    agents: { entries: { main: { workspace: path.join(directory, "workspace") } } },
    plugins: { enabled: false },
    cron: { enabled: false },
  };
  writeFileSync(configPath, JSON.stringify(config));
  process.env = createGatewayBenchEnv(path.join(directory, "home"), configPath, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_STATE_DIR: directory,
      TMPDIR: path.join(directory, "tmp"),
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_TEST_MINIMAL_GATEWAY: "1",
      VITEST: "true",
    },
  });
  const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
    await import("../../src/config/runtime-snapshot.js");
  const { replaceSessionEntrySync, persistSessionTranscriptTurn } =
    await import("../../src/config/sessions/session-accessor.js");
  const { borrowOpenClawAgentDatabase, closeOpenClawAgentDatabasesAsync } =
    await import("../../src/state/openclaw-agent-db.js");
  setRuntimeConfigSnapshot(config);
  const now = Date.UTC(2026, 0, 1);
  for (const id of [...chatIds, largeSession]) {
    const scope = { agentId: "main", sessionKey: sessionKey(id), sessionId: id };
    replaceSessionEntrySync(scope, { sessionId: id, updatedAt: now });
    if (id !== largeSession) {
      await persistSessionTranscriptTurn(scope, {
        cwd: path.join(directory, "workspace"),
        updateMode: "none",
        messages: [{ now, message: { role: "user", content: "Synthetic chat", timestamp: now } }],
      });
    }
  }
  const owner = borrowOpenClawAgentDatabase({ agentId: "main" });
  try {
    const insert = owner.db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
    );
    const toolText = "x".repeat(toolBytes);
    owner.db.exec("BEGIN");
    for (let seq = 1; seq <= events; seq++) {
      const timestamp = now + seq * 1000;
      const message =
        seq % 2
          ? {
              role: "assistant",
              content: "Synthetic reply",
              provider: "synthetic",
              model: "fixture",
              usage: { input: 13, output: 7, totalTokens: 20, cost: { total: 0.001 } },
            }
          : { role: "toolResult", content: toolText, toolName: "fixture" };
      insert.run(
        largeSession,
        seq,
        JSON.stringify({
          type: "message",
          id: String(seq),
          parentId: seq === 1 ? null : String(seq - 1),
          timestamp: new Date(timestamp).toISOString(),
          message,
        }),
        timestamp,
      );
    }
    owner.db.exec("COMMIT");
  } finally {
    owner.release();
  }
  await closeOpenClawAgentDatabasesAsync();
  clearRuntimeConfigSnapshot();
  const { startGatewayServer } = await import("../../src/gateway/server.js");
  const { getWorkerMessageMetrics } = await import("../../src/infra/worker-message-metrics.js");
  const { onWorkerRequestMetrics } = await import("../../src/infra/worker-request-diagnostics.js");
  const { setDiagnosticsEnabledForProcess } = await import("../../src/infra/diagnostic-events.js");
  const workerExchanges = () =>
    getWorkerMessageMetrics().find(
      (metric) => metric.kind === "task_request" && metric.direction === "from_worker",
    )?.messages ?? 0;
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  const driver = new Worker(new URL(import.meta.url), {
    workerData: port,
    execArgv: process.execArgv.filter((argument) => argument !== "--expose-gc"),
  });
  try {
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<DriverResult>();
    driver.on("error", (error) => {
      ready.reject(error);
      done.reject(error);
    });
    void done.promise.catch(() => undefined);
    driver.on("message", (result: DriverResult | { phase: "ready" }) => {
      if (result.phase === "ready") {
        ready.resolve();
      } else {
        done.resolve(result);
      }
    });
    await ready.promise;
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const rssBefore = process.memoryUsage.rss();
    const oldGenerationBytes = () =>
      getHeapSpaceStatistics()
        .filter(
          ({ space_name }) => space_name === "old_space" || space_name === "large_object_space",
        )
        .reduce((sum, { space_used_size }) => sum + space_used_size, 0);
    const oldGenerationBefore = oldGenerationBytes();
    const beforeExchanges = workerExchanges();
    const started = performance.now();
    const hostLoad = loadavg();
    const slowWorker: { kind: string; request: string; phase: string; at: number; ms: number }[] =
      [];
    setDiagnosticsEnabledForProcess(true);
    const stopObserving = onWorkerRequestMetrics(
      (kind, request, phase, _depth, queueMs, durationMs) => {
        const ms = queueMs ?? durationMs;
        if (ms !== undefined && ms > 250 && slowWorker.length < 100) {
          slowWorker.push({ kind, request, phase, at: performance.now() - started, ms });
        }
      },
    );
    const eventLoop = monitorEventLoopDelay({ resolution: 10 });
    eventLoop.enable();
    let peak = before;
    let rssPeak = rssBefore;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      rssPeak = Math.max(rssPeak, process.memoryUsage.rss());
    }, 10);
    driver.postMessage(historyOnlyMs, []);
    const result = await done.promise.finally(() => {
      clearInterval(sampler);
      eventLoop.disable();
      stopObserving();
    });
    const exchanges = workerExchanges() - beforeExchanges;
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    rssPeak = Math.max(rssPeak, process.memoryUsage.rss());
    global.gc();
    const immediate = process.memoryUsage().heapUsed;
    const measurement = {
      ...result,
      events,
      toolBytes,
      profile,
      historyOnlyMs,
      hostLoad,
      before,
      peak,
      immediate,
      rssBefore,
      rssPeak,
      rssImmediate: process.memoryUsage.rss(),
      oldGenerationBefore,
      oldGenerationImmediate: oldGenerationBytes(),
      exchanges,
      eventLoopMaxMs: eventLoop.max / 1e6,
      slowWorker,
    };
    console.log(JSON.stringify(measurement));
    await delay(retainMs);
    global.gc();
    const retained = process.memoryUsage().heapUsed;
    writeFileSync(
      path.join(directory, "result.json"),
      JSON.stringify(
        { ...measurement, retainMs, retained, oldGenerationRetained: oldGenerationBytes() },
        null,
        2,
      ),
    );
    if (values.check) {
      assert(
        result.details.every(({ error }) => !error),
        "Usage detail reads must succeed",
      );
      assert.equal(exchanges, 0, "Fixture has billed prices and must not stream transcript frames");
      assert(result.chat.whileBothPending >= chatCount, "Chats must complete during both reads");
      assert(result.chat.p99 < 500, "Chat p99 must stay below 500 ms");
      assert(peak - before < 1_000_000_000, "Main heap growth must stay below 1 GB");
    }
  } finally {
    await driver.terminate();
    await server.close({ reason: "Synthetic usage contention run complete" });
  }
}

if (isMainThread) {
  await measure();
} else {
  assert(typeof workerData === "number");
  await drive(workerData);
}
