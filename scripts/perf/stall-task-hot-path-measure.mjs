import assert from "node:assert/strict";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

assert(process.env.OPENCLAW_STATE_DIR, "Use a synthetic state directory");
assert.equal(typeof globalThis.gc, "function", "Run with --expose-gc");
const baseline = process.argv[2];
const baselineModules = new Set(
  ["net/guarded-body-stream.ts", "main-thread-stall.ts"].map(
    (path) => new URL(`../../src/infra/${path}`, import.meta.url).href,
  ),
);
const loadedBaseline = new Set();
const baselineHook =
  baseline &&
  registerHooks({
    load(url, context, nextLoad) {
      if (!baselineModules.has(url)) {
        return nextLoad(url, context);
      }
      loadedBaseline.add(url);
      return {
        format: "module-typescript",
        source: readFileSync(join(baseline, basename(fileURLToPath(url))), "utf8"),
        shortCircuit: true,
      };
    },
  });
const [
  { wrapGuardedBodyStream },
  { createMainThreadStallMonitor, getMainThreadTaskName, runWithMainThreadTask },
] = await Promise.all([
  import("../../src/infra/net/guarded-body-stream.ts"),
  import("../../src/infra/main-thread-stall.ts"),
]);
baselineHook?.deregister();
assert.equal(loadedBaseline.size, baseline ? baselineModules.size : 0);
const [
  { setRuntimeConfigSnapshot },
  { createGatewayBroadcaster },
  {
    createChatRunState,
    createSessionEventSubscriberRegistry,
    createSessionMessageSubscriberRegistry,
  },
  { startGatewayEventSubscriptions },
  { GatewayClientRegistry },
  { GatewayScheduler },
  { createSubsystemLogger },
  { emitSessionLifecycleEvent },
] = await Promise.all([
  import("../../src/config/runtime-snapshot.ts"),
  import("../../src/gateway/server-broadcast.ts"),
  import("../../src/gateway/server-chat-state.ts"),
  import("../../src/gateway/server-runtime-subscriptions.ts"),
  import("../../src/gateway/server/client-registry.ts"),
  import("../../src/infra/gateway-scheduler.ts"),
  import("../../src/logging/subsystem.ts"),
  import("../../src/sessions/session-lifecycle-events.ts"),
]);

const chunk = new TextEncoder().encode('data: {"text":"synthetic"}\n\n');
const stores = Array.from({ length: 12 }, () => new AsyncLocalStorage());
const stream = async (count) => {
  let sent = 0;
  let released = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent++ < count) {
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
  const reader = wrapGuardedBodyStream({
    body,
    task: "http:provider:body",
    refreshTimeout() {},
    cleanup: () => released++,
  }).getReader();
  let received = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    assert.equal(next.value, chunk);
    received++;
  }
  reader.releaseLock();
  assert.equal(received, count);
  assert.equal(released, 1);
};

setRuntimeConfigSnapshot({});
const peers = 32;
let frames = 0;
const sessionEventSubscribers = createSessionEventSubscriberRegistry();
const clients = new GatewayClientRegistry(
  Array.from({ length: peers }, (_, index) => {
    const connId = `synthetic-${index}`;
    sessionEventSubscribers.subscribe(connId);
    return {
      connId,
      connect: { role: "operator", scopes: ["operator.read"] },
      socket: {
        readyState: 1,
        bufferedAmount: 0,
        send(_frame, _options, done) {
          assert.equal(getMainThreadTaskName(), "gateway:session-event");
          frames++;
          done();
        },
      },
    };
  }),
);
const scheduler = new GatewayScheduler();
const chatRunState = createChatRunState();
const subscriptions = startGatewayEventSubscriptions({
  ...createGatewayBroadcaster({ clients }),
  scheduler: scheduler.scope(),
  signal: scheduler.signal,
  log: createSubsystemLogger("stall-task-hot-path-measure"),
  nodeHasSessionSubscribers: () => false,
  nodeSendToSession() {},
  refreshConnectedUserProfiles() {},
  agentRunSeq: new Map(),
  chatRunState,
  toolEventRecipients: chatRunState.toolEventRecipients,
  sessionEventSubscribers,
  sessionMessageSubscribers: createSessionMessageSubscriberRegistry(),
});
async function fanout(count) {
  frames = 0;
  const event = { sessionKey: "agent:main:synthetic", agentId: "main", reason: "delete" };
  for (let index = 0; index < count; index++) {
    emitSessionLifecycleEvent(event);
  }
  await setImmediate();
  assert.equal(frames, count * peers);
}

async function promiseGate(count) {
  const { promise, resolve } = Promise.withResolvers();
  const methods = ["sessions.list", "chat.history", "sessions.describe", "sessions.resolve"];
  let completed = 0;
  const waiters = Array.from({ length: count }, (_, index) =>
    runWithMainThreadTask(`gateway:rpc:${methods[index % methods.length]}`, async () => {
      await promise;
      completed++;
    }),
  );
  resolve();
  await Promise.all(waiters);
  assert.equal(completed, count);
  await setImmediate();
}

async function measure(name, count, work) {
  await work(count);
  await work(count);
  globalThis.gc();
  const allocation = () => getHeapStatistics().total_allocated_bytes;
  const load = loadavg();
  const before = allocation();
  const cpuBefore = process.threadCpuUsage();
  const started = performance.now();
  await work(count);
  const elapsedMs = performance.now() - started;
  const cpu = process.threadCpuUsage(cpuBefore);
  const allocatedBytes = allocation() - before;
  assert(Number.isFinite(allocatedBytes), "Requires the Node 26 heap allocation counter");
  let storeEntries = 0;
  const hook = createHook({
    init(_id, type) {
      if (type === "OpenClawAsyncStore" && getMainThreadTaskName() === name) {
        storeEntries++;
      }
    },
  }).enable();
  try {
    await work(count);
  } finally {
    hook.disable();
  }
  return {
    count,
    storeEntries,
    allocatedBytes,
    bytesPerOperation: allocatedBytes / count,
    elapsedMs,
    cpuMs: (cpu.user + cpu.system) / 1_000,
    load,
  };
}

const monitor = createMainThreadStallMonitor();
monitor.setEventLoopSampling(true);
try {
  const provider = await stores.reduceRight(
    (run, storage) => () => storage.run(true, run),
    () => measure("http:provider:body", 16_384, stream),
  )();
  const broadcast = await measure("gateway:session-event", 2_048, fanout);
  const gate = await measure("gateway:rpc:sessions.list", 16_384, promiseGate);
  console.log(JSON.stringify({ node: process.version, provider, broadcast, gate, peers }));
} finally {
  monitor.stop();
  subscriptions.transcriptUnsub();
  subscriptions.lifecycleUnsub();
  await subscriptions.agentUnsub();
  await scheduler.stop();
}
