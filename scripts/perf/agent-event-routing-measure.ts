import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { parseArgs } from "node:util";
import {
  emitAgentEvent,
  getAgentEventLifecycleGeneration,
  onAgentRuntimeEvent,
  resetAgentEventsForTest,
  withAgentRunLifecycleGeneration,
} from "../../src/infra/agent-events.js";
import {
  clearAgentRunContext,
  registerAgentRunContext,
} from "../../src/infra/agent-run-registry.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    events: { type: "string", default: "20000" },
    allocation: { type: "boolean", default: false },
    dormant: { type: "string" },
  },
});
const events = parseStrictIntegerOption({
  raw: values.events,
  label: "--events",
  min: 1,
  fallback: 20000,
});
const runs = Array.from({ length: 8 }, (_, index) => `synthetic-${index}`);
const assistant = { stream: "assistant", data: { delta: "ok " } };
const start = { stream: "tool", data: { phase: "start", name: "read", toolCallId: "tool" } };
const result = {
  stream: "tool",
  data: { phase: "result", name: "read", toolCallId: "tool", result: "ok" },
};
const inputs = runs.map((runId) =>
  [assistant, start, result].map((event) => ({ runId, stream: event.stream, data: event.data })),
);
const hash = createHash("sha256");
let deliveries = 0;
let capture = true;
resetAgentEventsForTest();
for (let index = 0; index < 64; index++) {
  onAgentRuntimeEvent((event) => {
    deliveries++;
    if (capture && index === 0) {
      hash.update(JSON.stringify({ ...event, ts: 0 }));
    }
  });
}
async function observeProgress(raw: string) {
  const dormant = parseStrictIntegerOption({ raw, label: "--dormant", min: 0, fallback: 0 });
  assert(dormant <= 256, "--dormant exceeds the observer's 256-run limit");
  const { createSessionObserver } = await import("../../src/gateway/session-observer.js");
  const { createSessionObserverEventSink } =
    await import("../../src/gateway/session-observer-events.js");
  const { createSessionMessageSubscriberRegistry, createSessionEventSubscriberRegistry } =
    await import("../../src/gateway/server-chat-state.js");
  const viewers = createSessionEventSubscriberRegistry();
  viewers.subscribe("viewer");
  let reads = 0;
  const observer = createSessionObserver({
    subscribers: createSessionMessageSubscriberRegistry(),
    sessionEventSubscribers: viewers,
    getConfig: () => ({}),
    readSession: (key) => {
      reads++;
      return { sessionId: key, updatedAt: 1 };
    },
    broadcastToConnIds() {},
  });
  observer.setConnectionVisibility("viewer", true);
  for (let index = 0; index < dormant; index++) {
    const runId = `dormant-${index}`;
    const sessionKey = `agent:main:${runId}`;
    await observer.handleEventAsync({
      runId,
      sessionKey,
      agentId: "main",
      seq: 1,
      ts: 1,
      stream: "item",
      data: { kind: "preamble", phase: "start" },
    });
    assert.equal((await observer.getCompanionSnapshotAsync(sessionKey, "main")).runId, runId);
  }
  observer.setConnectionVisibility("viewer", false);
  reads = 0;
  const pending: Promise<void>[] = [];
  let routed = 0;
  const unsubscribe = onAgentRuntimeEvent(
    createSessionObserverEventSink(
      {
        handleEventAsync(event) {
          if (event.agentId === "main" && event.sessionKey === `agent:main:${event.runId}`) {
            routed++;
          }
          const work = observer.handleEventAsync(event);
          pending.push(work);
          return work;
        },
      },
      (error) => {
        throw error;
      },
    ),
  );
  return {
    dormant,
    async drain(count: number) {
      assert.equal(pending.length, count);
      assert.equal(routed, count);
      routed = 0;
      await Promise.all(pending);
      pending.length = 0;
      assert.equal(reads, 0);
    },
    async close() {
      unsubscribe();
      await observer.disposeAsync();
    },
  };
}
function batch(count: number, offset = 0) {
  for (let index = offset; index < offset + count; index++) {
    const phase = Math.floor(index / runs.length) % 100;
    emitAgentEvent(inputs[index % runs.length]![phase === 0 ? 1 : phase === 99 ? 2 : 0]!);
  }
}
await withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), async () => {
  for (const runId of runs) {
    registerAgentRunContext(runId, {
      agentId: "main",
      sessionKey: `agent:main:${runId}`,
      sessionId: runId,
      isControlUiVisible: true,
      projectSessionLifecycle: true,
      projectSessionMessages: true,
      verboseLevel: "off",
      registeredAt: 1,
    });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1 } });
  }
  const observer = values.dormant === undefined ? undefined : await observeProgress(values.dormant);
  const runObservedBatch = async (count: number) => {
    assert(observer);
    // Drain between bursts so every progress event fits in the observer's queue.
    for (let offset = 0; offset < count; offset += 128) {
      const size = Math.min(128, count - offset);
      batch(size, offset);
      await observer.drain(size);
    }
  };
  const coldStart = performance.now();
  if (observer) {
    await runObservedBatch(2000);
  } else {
    batch(2000);
  }
  const firstBatchMs = performance.now() - coldStart;
  const goldenHash = hash.digest("hex");
  capture = false;
  deliveries = 0;
  globalThis.gc?.();
  const inspector = new Session();
  if (values.allocation) {
    await startCollectedHeapSampling(inspector, 1024);
  }
  const cpuStart = process.threadCpuUsage();
  const started = performance.now();
  if (observer) {
    await runObservedBatch(events);
  } else {
    batch(events);
  }
  const elapsedMs = performance.now() - started;
  const cpu = process.threadCpuUsage(cpuStart);
  let allocatedBytes: number | undefined;
  if (values.allocation) {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    allocatedBytes = sumSampledHeapBytes(profile.head);
    inspector.disconnect();
  }
  assert.equal(deliveries, events * 64);
  console.log(
    JSON.stringify({
      events,
      deliveries,
      allocation: values.allocation,
      goldenHash,
      ...(observer ? { dormant: observer.dormant, firstBatchMs } : {}),
      elapsedMs,
      cpuUsPerEvent: (cpu.user + cpu.system) / events,
      allocatedBytesPerEvent: allocatedBytes === undefined ? undefined : allocatedBytes / events,
      memory: process.memoryUsage(),
      load: loadavg(),
    }),
  );
  await observer?.close();
  for (const runId of runs) {
    clearAgentRunContext(runId);
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
  }
});
resetAgentEventsForTest();
