import { expect, it, vi } from "vitest";
import {
  addSession,
  appendOutput,
  deleteSession,
  markBackgrounded,
  markExited,
} from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { createMainThreadStallMonitor } from "../infra/main-thread-stall.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "./server-runtime-subscriptions.test-support.js";

const runtimeConfigState = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
// mock-isolation: Subscription and transcript readers share the fixture config without live file I/O.
vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => runtimeConfigState.value,
  getRuntimeConfigSnapshot: () => runtimeConfigState.value,
}));
vi.mock("../audit/audit-recorder.js", () => ({
  createAuditEventRecorder: () => ({
    record: vi.fn(),
    recordTool: vi.fn(),
    recordMessage: vi.fn(),
    recordExecutionIdentity: vi.fn(),
    recordExecutionDecision: vi.fn(),
    stop: vi.fn(async () => {}),
  }),
}));

it("attributes detached lifecycle and transcript fan-out to session-event publication", async () => {
  const params = createSubscriptionTestFixture().createParams();
  const sessionKey = "agent:main:publication";
  params.sessionEventSubscribers.subscribe("viewer");
  let now = 0;
  const monitor = createMainThreadStallMonitor(() => now);
  const viewer = createBroadcastPeer("viewer", true);
  viewer.client.socket.recordEventSent = () => {
    now += 300;
  };
  params.broadcastToConnIds = broadcastFor([viewer]).broadcastToConnIds;
  const subscriptions = startGatewayEventSubscriptions(params);
  try {
    emitSessionLifecycleEvent({ sessionKey, agentId: "main", reason: "delete" });
    emitSessionTranscriptUpdate({
      target: { sessionKey, agentId: "main", sessionId: "publication" },
      messageSeq: 1,
      message: { role: "user", content: "Synthetic message" },
    });
    await subscriptions.agentUnsub();
    expect(viewer.frames.map(({ event }) => event).toSorted()).toEqual([
      "session.message",
      "sessions.changed",
    ]);
    expect(monitor.drain().stalls.map(({ task, taskMs }) => [task, taskMs])).toEqual([
      ["gateway:session-event:publish", 300],
      ["gateway:session-event:publish", 300],
    ]);
  } finally {
    monitor.stop();
    heartbeatNotifications.onEvent = () => {};
    subscriptions.transcriptUnsub();
    subscriptions.lifecycleUnsub();
  }
});

it("coalesces background process changes without invalidating session rows and stops on disposal", async () => {
  const listeners = readGlobalSingleton(Symbol.for("openclaw.internalSessionTranscriptListeners"));
  if (!(listeners instanceof Set)) {
    throw new Error("Transcript listener registry is unavailable");
  }
  const baseline = listeners.size;
  vi.useFakeTimers();
  const params = createSubscriptionTestFixture().createParams();
  const unsubs = startGatewayEventSubscriptions(params);
  try {
    const process = createProcessSessionFixture({ id: "build" });
    process.scopeKey = "agent:main:process-owner";
    process.agentId = "main";
    addSession(process);
    appendOutput(process, "stdout", "Starting");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(params.broadcast).not.toHaveBeenCalled();
    markBackgrounded(process);
    for (let index = 0; index < 20; index++) {
      appendOutput(process, "stdout", "More output");
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(params.broadcast).toHaveBeenCalledExactlyOnceWith(
      "sessions.processes.changed",
      { sessionKey: process.scopeKey, agentId: "main" },
      { sessionKeys: [process.scopeKey], agentId: "main", dropIfSlow: true },
    );
    markExited(process, 0, null, "completed");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(params.broadcast).toHaveBeenCalledTimes(2);
    deleteSession(process.id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(params.broadcast).toHaveBeenCalledTimes(3);
    const later = createProcessSessionFixture({ id: "later-build", backgrounded: true });
    later.scopeKey = process.scopeKey;
    later.agentId = "main";
    addSession(later);
    unsubs.lifecycleUnsub();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(params.broadcast).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    await unsubs.agentUnsub();
    heartbeatNotifications.onEvent = () => {};
    unsubs.transcriptUnsub();
    expect.soft(listeners.size).toBe(baseline);
    unsubs.lifecycleUnsub();
    resetProcessRegistryForTests();
  }
});
