import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  markBackgrounded,
  markExited,
} from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import * as utilityCompletion from "../agents/utility-completion.js";
import { setAppliedRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { createMainThreadStallMonitor } from "../infra/main-thread-stall.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
import { GatewayConnectionWork } from "./server-connection-work.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "./server-runtime-subscriptions.test-support.js";
import {
  activityRecapResult,
  messages,
  preparedActivityRecapModel,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";
import * as sessionObserverModel from "./session-observer-model.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";
import { createRpcSourceForTest, enqueueRpcSourceForTest } from "./test-helpers.rpc-source.js";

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

const replacements = ["reset", "pre-queue reset", "replacement", "store alias"];
const otherOwners = ["other Gateway", "other store", "other session"];
const missing = ["missing entry", "missing row", "missing projection", "missing session ID"];
const legacyRows = ["missing legacy row", "missing legacy row until preparation"];
const cases = [...replacements, ...otherOwners, ...missing, ...legacyRows];

it.each(cases)("publishes only current queue evidence across lazy delivery: %s", async (change) => {
  const params = createSubscriptionTestFixture().createParams();
  const sessionKey = "agent:main:queued";
  const agentId = "main";
  const storePath = "/synthetic/queued.sqlite";
  params.resolveGatewayContext = () => undefined;
  const entry = { sessionId: "original", updatedAt: 1 };
  const legacy = legacyRows.includes(change);
  const nextId = change === "replacement" ? "new" : entry.sessionId;
  const next = { sessionId: nextId, lifecycleRevision: "next", updatedAt: 2 };
  const absent = change === "missing row" || change === "missing legacy row";
  const store: Record<string, typeof entry> = absent ? {} : { [sessionKey]: entry };
  const rows =
    change === "missing projection"
      ? undefined
      : createSessionRowProjectionFixture({ cfg: {}, storePath, store });
  const sourcePath = change === "store alias" ? "/synthetic/alias.sqlite" : storePath;
  if (rows && change === "store alias") {
    rows.physicalPaths = (path) => [path === sourcePath ? storePath : path];
  }
  params.getSessionRowProjection = () => rows;
  params.sessionEventSubscribers.subscribe("viewer");
  const viewer = createBroadcastPeer("viewer", true);
  params.broadcastToConnIds = broadcastFor([viewer]).broadcastToConnIds;
  const subscriptions = startGatewayEventSubscriptions(params);
  const current = "00000000-0000-4000-8000-000000000002";
  const original = "00000000-0000-4000-8000-000000000001";
  const queued = (id: string, sessionId: string) => {
    const first = id === original;
    const path = first && change === "other store" ? "/synthetic/other.sqlite" : sourcePath;
    const source = { sessionKey, agentId, sessionId, storePath: path };
    const { input } = createRpcSourceForTest({}, source);
    const foreign = first && change === "other Gateway";
    bindGatewayContextResolver(input, foreign ? () => undefined : params.resolveGatewayContext);
    input.inputEchoId = legacy ? undefined : id;
    const row = rows?.capture({ key: sessionKey, agentId });
    input.inputEchoLifecycleRevision = row?.entry?.lifecycleRevision;
    if (first && change === "missing entry" && rows && row) {
      const loading = { ...row, entry: undefined, unresolvedDatabaseFacts: true as const };
      vi.spyOn(rows, "capture").mockReturnValueOnce(loading);
    }
    if (first && change === "pre-queue reset") {
      rows?.setEntry(sessionKey, next);
    }
    expect(enqueueRpcSourceForTest(input)).toBe(true);
  };
  try {
    const originalId = change === "other session" ? "other" : entry.sessionId;
    queued(original, change === "missing session ID" ? " " : originalId);
    if (legacy && rows) {
      vi.spyOn(rows, "capture").mockReturnValueOnce(undefined);
    } else if (rows) {
      if (!otherOwners.includes(change)) {
        rows.setEntry(sessionKey, next);
      }
      queued(current, next.sessionId);
    }
  } finally {
    await subscriptions.agentUnsub();
    heartbeatNotifications.onEvent = () => {};
    subscriptions.transcriptUnsub();
    subscriptions.lifecycleUnsub();
    rows?.dispose();
  }
  const notices = viewer.frames.map(({ event, payload }) => {
    expect(event).toBe("sessions.changed");
    expect(payload).toMatchObject({ sessionKey, reason: "agent.input.queued" });
    expect(payload).not.toHaveProperty("inputOwner");
    return payload;
  });
  if (missing.includes(change) || legacy) {
    if (change === "missing legacy row until preparation" || change === "missing row") {
      expect(notices[0]).toMatchObject({ session: { sessionId: "original" } });
    }
    expect(notices[0]).toMatchObject({ inputIdsIncomplete: true });
    expect(notices.shift()).not.toHaveProperty("inputIds");
  }
  expect(notices).toMatchObject(rows && !legacy ? [{ inputIds: [current] }] : []);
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
    const automationKey = "agent:main:cron:nightly";
    params.getSessionRowProjection = () =>
      ({ isConfirmedAbsent: ({ key }: { key: string }) => key.endsWith(":unrecorded") }) as never;
    for (const run of ["recorded", "unrecorded"]) {
      const command = createProcessSessionFixture({ id: run, backgrounded: true });
      command.scopeKey = `${automationKey}:run:${run}`;
      command.agentId = "main";
      addSession(command);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      vi
        .mocked(params.broadcast)
        .mock.calls.slice(3)
        .map((call) => call[2]?.sessionKeys),
    ).toEqual([
      [`${automationKey}:run:recorded`],
      [`${automationKey}:run:recorded`, automationKey],
      [`${automationKey}:run:unrecorded`],
      [automationKey],
    ]);
    const later = createProcessSessionFixture({ id: "later-build", backgrounded: true });
    later.scopeKey = process.scopeKey;
    later.agentId = "main";
    addSession(later);
    unsubs.lifecycleUnsub();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(params.broadcast).toHaveBeenCalledTimes(7);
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

it.for(["before startup", "before inherited connection drain"])(
  "cancels auxiliary model work %s",
  async (phase, { signal }) => {
    let unsubs: ReturnType<typeof startGatewayEventSubscriptions> | undefined;
    const testState = await createOpenClawTestState({ scenario: "minimal" });
    const connectionWork = new GatewayConnectionWork();
    const started = createDeferred();
    const finish = createDeferred();
    using auth = vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth");
    auth.mockResolvedValue(true);
    using prepared = vi.spyOn(sessionObserverModel, "defaultPrepareModel").mockResolvedValue({
      ...preparedActivityRecapModel,
      agentDir: testState.path("agent"),
    });
    using complete = vi
      .spyOn(sessionObserverModel, "defaultCompleteModel")
      .mockImplementation(async () => {
        started.resolve();
        await finish.promise;
        return activityRecapResult("Finished.");
      });
    let draining: Promise<void> | undefined;
    try {
      runtimeConfigState.value = { agents: { defaults: { utilityModel: "test/utility" } } };
      await setAppliedRuntimeConfigSnapshot(runtimeConfigState.value, runtimeConfigState.value);
      const entry = await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: 1,
      });
      await messages(70);
      if (phase === "before startup") {
        connectionWork.beginClose();
      }
      unsubs = startGatewayEventSubscriptions({
        ...createSubscriptionTestFixture().createParams(),
        signal: connectionWork.signal,
      });
      if (phase === "before startup") {
        expect(
          (await unsubs.sessionActivitySummaries.ensure(target, entry ?? undefined)).state,
        ).toBe("unavailable");
        expect(prepared).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
        return;
      }
      await connectionWork.track(() =>
        unsubs!.sessionActivitySummaries.ensure(target, entry ?? undefined),
      );
      await withinTest(started.promise, signal);
      expect(complete).toHaveBeenCalledOnce();
      let drained = false;
      draining = connectionWork.drain().then(() => {
        drained = true;
      });
      expect(complete.mock.calls[0]![0].abortSignal?.aborted).toBe(true);
      await nextTurn();
      expect(drained).toBe(false);
      finish.resolve();
      await draining;
      await unsubs.agentUnsub();
      expect(loadSessionEntryReadOnly(scope)?.activitySummary).toBeUndefined();
    } finally {
      finish.resolve();
      await unsubs?.agentUnsub();
      heartbeatNotifications.onEvent = () => {};
      unsubs?.transcriptUnsub();
      unsubs?.lifecycleUnsub();
      await draining;
      await testState.cleanup();
    }
  },
);
