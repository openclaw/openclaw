import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { createDeferredCore } from "../../src/shared/deferred.js";

const root = await mkdtemp(path.join(tmpdir(), "turn-end-"));
process.env.OPENCLAW_HOME = root;
process.env.OPENCLAW_STATE_DIR = root;
process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
const { closeOpenClawAgentDatabasesAsync, openOpenClawAgentDatabase } =
  await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} = await import("../../src/config/sessions/session-accessor.js");
const { isIndexedSessionEntry } = await import("../../src/config/sessions/session-entry-codec.js");
const { persistGatewaySessionLifecycleEvent } =
  await import("../../src/gateway/session-lifecycle-state.js");
const { readVisibleSessionActivityAt } =
  await import("../../src/gateway/session-row-transcript-backfill.js");
setRuntimeConfigSnapshot({});
const storePath = openOpenClawAgentDatabase({ agentId: "main" }).path;

async function measure(writers: number, prefix: string) {
  const timestamp = Date.now();
  const startedAt = timestamp - 10;
  const endedAt = timestamp + 1000;
  const sessions = Array.from({ length: writers + 1 }, (_, i) => {
    const sessionId = `turn-${prefix}-${i}`;
    return {
      agentId: "main",
      storePath,
      sessionId,
      sessionKey: `agent:main:dashboard:${sessionId}`,
    };
  });
  const [target, ...siblings] = sessions;
  assert(target);
  for (const scope of sessions) {
    const runId = scope.sessionId;
    await persistSessionTranscriptTurn(scope, {
      messages: [
        {
          message: {
            role: "assistant",
            content: "Finished",
            timestamp,
            stopReason: "stop",
            __openclaw: { runId },
          },
        },
      ],
      touchSessionEntry: false,
    });
    await replaceSessionEntry(scope, {
      sessionId: scope.sessionId,
      lifecycleRunId: runId,
      lifecycleRevision: runId,
      startedAt,
      updatedAt: startedAt,
      lastActivityAt: timestamp - 20,
    });
  }
  const sessionEntry = loadSessionEntry(target);
  assert(sessionEntry);
  assert.equal(await readVisibleSessionActivityAt({ ...target, sessionEntry }), timestamp);
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: String(i).padEnd(1024, "x"),
    timestamp: timestamp + i + 1,
  }));
  const latencies: number[] = [];
  const first = createDeferredCore();
  let burstMs = 0;
  const start = performance.now();
  const appends = siblings.map(async (scope) => {
    for (const message of messages) {
      const before = performance.now();
      await appendTranscriptMessage(scope, { message });
      const finished = performance.now();
      latencies.push(finished - before);
      burstMs = finished - start;
      first.resolve();
    }
  });
  const burst = Promise.all(appends);
  try {
    await Promise.race([first.promise, burst]);
    const before = performance.now();
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      event: {
        ts: endedAt,
        sessionId: target.sessionId,
        runId: target.sessionId,
        data: { phase: "end", startedAt, endedAt, stopReason: "stop" },
      },
    });
    const endMs = performance.now() - before;
    const completed = latencies.length;
    await burst;
    assert.equal(latencies.length, writers * messages.length);
    const entry = loadSessionEntry(target);
    assert.equal(entry?.status, "done");
    assert.equal(entry.lastRunId, target.sessionId);
    assert.equal(entry.lastActivityAt, timestamp);
    for (const scope of sessions) {
      const events = (await loadTranscriptEvents(scope))
        .filter(isIndexedSessionEntry)
        .filter((event) => event.type === "message");
      assert.equal(events.length, scope === target ? 1 : 21);
      for (const [i, event] of events.slice(1).entries()) {
        assert.partialDeepStrictEqual(event, { type: "message", message: messages[i] });
      }
    }
    latencies.sort((a, b) => a - b);
    return {
      writers,
      endMs,
      completed,
      burstMs,
      appendP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
      load: loadavg(),
    };
  } finally {
    await Promise.allSettled(appends);
  }
}

try {
  await measure(1, "warmup");
  for (const writers of [0, 8, 32]) {
    console.log(JSON.stringify(await measure(writers, "sample-" + writers)));
  }
} finally {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await rm(root, { recursive: true, force: true });
}
