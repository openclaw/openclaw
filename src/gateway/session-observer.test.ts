import { expect, it, vi } from "vitest";
import type { SessionObserverDigest } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import * as pluginMetadata from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import * as receipts from "../sessions/terminal-cancellation-save.js";
import { defaultPrepareModel, type SessionObserverRead } from "./session-observer-model.js";
import * as observerReads from "./session-observer-read.js";
import {
  advanceAndFlush as advance,
  broadcastDigest as lastDigest,
  emitEvent,
  expectBroadcast,
  useObserverSuite,
  type Harness,
  type EventRoute,
} from "./session-observer-suite.test-support.js";
import {
  createObserverTimerTracker,
  type PersistDigestParams,
  declareObserverVisibility,
  event as observerEvent,
  flushObserver,
  modelMessage,
  persistedLiveDigest,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";
import { notifyGatewaySessionReset } from "./session-reset-notifications.js";

const { createHarness, activeHarnesses } = useObserverSuite();
const message = (headline: string, health: "on-track" | "done" = "on-track") =>
  modelMessage({ headline, health });

async function preamble(harness: Harness, progressText: string, route: EventRoute = {}) {
  await emitEvent(harness, "item", { kind: "preamble", phase: "update", progressText }, route);
}

async function addToolNotes(harness: Harness, runId = "run-1") {
  for (let index = 0; index < 4; index += 1) {
    await emitEvent(harness, "tool", { phase: "start", name: "read", args: { index } }, { runId });
  }
}

it("runs the watched session's utility model, profile and CLI route when the agent has no utility route", async () => {
  vi.spyOn(pluginMetadata, "getCurrentPluginMetadataSnapshot").mockReturnValue(
    createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "anthropic",
          modelCatalog: {
            providers: { anthropic: { defaultUtilityModel: "small", models: [{ id: "small" }] } },
          },
        },
      ],
    }),
  );
  const entry = {
    sessionId: "session-id",
    updatedAt: 0,
    providerOverride: "other",
    modelOverride: "large",
    authProfileOverride: "anthropic:team",
  };
  const harness = createHarness({
    config: {
      agents: {
        defaults: {
          model: "other/large",
          models: { "anthropic/large": { agentRuntime: { id: "claude-cli" } } },
        },
      },
    },
    readSession: vi.fn(() => entry),
    prepareModel: vi.fn(defaultPrepareModel),
  });
  await startAndAddToolNotes(harness.observer);
  expect(harness.readSession).toHaveBeenCalledOnce();
  entry.providerOverride = "anthropic";
  sessionChanges.emit({
    sessionKey: "agent:main:session-1",
    agentId: "main",
    scope: "session-entry",
  });
  await addToolNotes(harness);
  expect(harness.readSession).toHaveBeenCalledTimes(2);
  await advance(12_000);
  await vi.dynamicImportSettled();
  expect(harness.completeModel).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "anthropic",
      model: "small",
      authProfileId: "anthropic:team",
      agentHarnessRuntimeOverride: "claude-cli",
    }),
  );
});

it("does not retain notes for a watched run with no offered utility model", async () => {
  const defaults: { model: string; utilityModel?: string } = { model: "unoffered/large" };
  const harness = createHarness({ config: { agents: { defaults } } });
  await startAndAddToolNotes(harness.observer);
  expect(harness.readSession).toHaveBeenCalledOnce();
  expect(await harness.observer.getCompanionSnapshotAsync("agent:main:session-1", "main")).toEqual({
    agentId: "main",
    notes: [],
  });
  await addToolNotes(harness);
  defaults.utilityModel = "restored/small";
  await addToolNotes(harness);
  await advance(12_000);
  expect(harness.completeModel).toHaveBeenCalledOnce();
});

it("keeps global observer streams scoped to their owning agents", async () => {
  vi.setSystemTime(1_000);
  const harness = createHarness({ subscribe: false });
  for (const [conn, key] of [
    ["main", "agent:main:global"],
    ["legacy", "global"],
    ["work", "agent:work:global"],
    ["work-raw", "global"],
  ] as const) {
    harness.subscribers.subscribe(`conn-${conn}`, key)?.commit();
    declareObserverVisibility(harness.observer, `conn-${conn}`);
  }
  for (const agentId of ["main", "work"]) {
    await preamble(harness, `${agentId} work`, {
      runId: `run-${agentId}`,
      sessionKey: "global",
      agentId,
    });
  }
  await flushObserver();
  const delivery = (agentId: string, recipients: string[], sessionKeys: string[]) => [
    "session.observer",
    expect.objectContaining({ agentId, revision: 1, sessionKey: "global" }),
    new Set(recipients),
    expect.objectContaining({ sessionKeys }),
  ];
  expect(harness.broadcastToConnIds.mock.calls).toEqual([
    delivery(
      "main",
      ["conn-main", "conn-legacy", "conn-work-raw"],
      ["agent:main:global", "global"],
    ),
    delivery("work", ["conn-work"], ["agent:work:global"]),
  ]);
});

it("terminalizes a preamble-only digest without a utility model", async () => {
  const harness = createHarness({
    subscribe: false,
    broadSubscribe: true,
    config: { agents: { defaults: { utilityModel: "" } } },
  });
  await preamble(harness, "**Running** [tests](https://example.com) [[reply_to_current]]");
  expectBroadcast(harness, { headline: "Running tests" }, 0);
  expect(harness.completeModel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  await preamble(harness, "Wrapping up");
  await emitEvent(harness, "lifecycle", { phase: "end", startedAt: 0, endedAt: 40_000 });
  await flushObserver();

  expect(harness.completeModel).not.toHaveBeenCalled();
  expectBroadcast(harness, { headline: "Wrapping up", health: "done", revision: 3 });
  const terminalCount = harness.broadcastToConnIds.mock.calls.length;
  await preamble(harness, "Late preamble");
  await emitEvent(harness, "lifecycle", { phase: "end", startedAt: 0, endedAt: 40_001 });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(harness.broadcastToConnIds).toHaveBeenCalledTimes(terminalCount);
});

it.for(["success", "rejected", "superseded"] as const)(
  "fences active preamble-only terminal synthesis on its exact save: %s",
  async (mode) => {
    const save = createDeferred();
    void save.promise.catch(() => {});
    const terminal = observerEvent({
      stream: "lifecycle",
      data: {
        phase: "end",
        aborted: true,
        status: "cancelled",
        stopReason: "rpc",
        startedAt: 0,
        endedAt: 40_000,
      },
    });
    const observed = vi.fn((e: typeof terminal) => (e === terminal ? save.promise : undefined));
    const harness = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave: observed,
    });
    try {
      await preamble(harness, "Observed work");
      await flushObserver();
      expectBroadcast(harness, { headline: "Observed work" }, 0);
      expect(harness.completeModel).not.toHaveBeenCalled();
      harness.readSession.mockClear();
      harness.persistDigest.mockClear();
      harness.broadcastToConnIds.mockClear();
      const delivery = harness.observer.handleEventAsync(terminal);
      await flushObserver();
      expect(harness.readSession).toHaveBeenCalledTimes(0);
      expect(harness.persistDigest).toHaveBeenCalledTimes(0);
      expect(harness.broadcastToConnIds).toHaveBeenCalledTimes(0);
      if (mode === "superseded") {
        await emitEvent(
          harness,
          "lifecycle",
          { phase: "start", startedAt: 50_000 },
          { runId: "successor" },
        );
        await flushObserver();
        harness.readSession.mockClear();
        harness.persistDigest.mockClear();
        harness.broadcastToConnIds.mockClear();
      }
      if (mode === "rejected") {
        save.reject(new Error("unconfirmed cancellation"));
      } else {
        save.resolve();
      }
      await delivery;
      await flushObserver();
      await vi.advanceTimersByTimeAsync(0);
      await flushObserver();
      expect(observed).toHaveBeenCalledWith(terminal);
      if (mode === "success") {
        expect(harness.readSession.mock.calls.length).toBeGreaterThan(0);
        expect(harness.persistDigest).toHaveBeenCalledTimes(1);
        expectBroadcast(harness, { runId: terminal.runId, health: "failed" });
      } else {
        expect(harness.readSession).not.toHaveBeenCalled();
        expect(harness.persistDigest).not.toHaveBeenCalled();
        expect(harness.broadcastToConnIds).not.toHaveBeenCalled();
      }
    } finally {
      save.resolve();
    }
  },
);

function exactCancellation() {
  const save = createDeferred();
  const terminal = observerEvent({
    stream: "lifecycle",
    data: {
      phase: "end",
      aborted: true,
      status: "cancelled",
      stopReason: "rpc",
      startedAt: 1,
      endedAt: 40_000,
    },
  });
  void save.promise.catch(() => {});
  return {
    save,
    terminal,
    observedCancellationSave: (event: typeof terminal) =>
      event === terminal ? save.promise : undefined,
  };
}

it("retires only the cancelled run's armed preamble before an ordered read", async () => {
  const { save, terminal, observedCancellationSave } = exactCancellation();
  const h = createHarness({
    subscribe: false,
    broadSubscribe: true,
    config: { agents: { defaults: { utilityModel: "" } } },
    observedCancellationSave,
  });
  const other = { runId: "parallel-run", sessionKey: "agent:main:other" };
  try {
    await preamble(h, "Published");
    await preamble(h, "Other published", other);
    await preamble(h, "Obsolete update");
    await preamble(h, "Other next", other);
    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(2);
    h.readSession.mockClear();
    h.broadcastToConnIds.mockClear();
    await h.observer.handleEventAsync(terminal);
    await advance(2_100);
    expect(h.readSession.mock.calls.map(([key]) => key)).toEqual([other.sessionKey]);
    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
    expectBroadcast(h, { headline: "Other next", runId: other.runId });
    save.reject(new Error("unconfirmed cancellation"));
    await advance(0);
    expect(h.persistDigest).not.toHaveBeenCalled();
    expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
  } finally {
    save.resolve();
  }
});

it.for(["resolved", "rejected"] as const)(
  "drops an in-flight live model %s result before another ordered read on cancellation",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const model = createDeferred<ReturnType<typeof message>>();
    const completeModel = vi.fn(() => model.promise);
    const h = createHarness({ completeModel, observedCancellationSave });
    try {
      await startAndAddToolNotes(h.observer, { count: 5 });
      await advance(12_000);
      expect(completeModel).toHaveBeenCalledOnce();
      h.readSession.mockClear();
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      await h.observer.handleEventAsync(terminal);
      if (mode === "resolved") {
        model.resolve(message("Obsolete model"));
      } else {
        model.reject(new Error("late live failure"));
      }
      await advance(0);
      expect(h.readSession).not.toHaveBeenCalled();
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      expect(h.persistDigest).not.toHaveBeenCalled();
    } finally {
      model.resolve(message("Cleanup"));
      save.reject(new Error("unconfirmed cancellation"));
    }
  },
);

it.for(["success", "rejected", "reset", "disposed"] as const)(
  "finishes the hidden run only on its own confirmed save: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const row = { sessionId: "session-id", updatedAt: 0 };
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave,
      readSession: vi.fn(() => row),
    });
    try {
      await emitEvent(h, "item", { kind: "preamble", phase: "end", progressText: "Before stop" });
      await advance(0);
      expect(h.persistDigest).toHaveBeenCalledTimes(1);
      const prev = h.persistDigest.mock.calls[0]![0].digest;
      await h.observer.handleEventAsync(terminal);
      h.observer.setConnectionVisibility("conn-1", false);
      await h.observer.handleEventAsync(terminal);
      expect(h.persistDigest).toHaveBeenCalledTimes(1);
      h.broadcastToConnIds.mockClear();
      if (mode === "reset") {
        row.sessionId = "replacement";
        notifyGatewaySessionReset("agent:main:session-1", "main");
        await advance(0);
      }
      const disposed = mode === "disposed" ? h.observer.disposeAsync() : undefined;
      h.readSession.mockClear();
      if (mode === "rejected") {
        save.reject(new Error("unconfirmed cancellation"));
      } else {
        save.resolve();
      }
      if (disposed) {
        await disposed;
      } else {
        await advance(0);
        await h.observer.handleEventAsync(terminal);
        await advance(0);
      }
      if (mode === "success") {
        expect(h.persistDigest).toHaveBeenCalledTimes(2);
        expect(h.persistDigest.mock.calls[1]![0].digest).toMatchObject({
          sessionId: "session-id",
          runId: terminal.runId,
          health: "failed",
          headline: prev.headline,
          revision: prev.revision + 1,
        });
      } else {
        expect(h.readSession).not.toHaveBeenCalled();
        expect(h.persistDigest).toHaveBeenCalledTimes(1);
      }
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    } finally {
      save.resolve();
    }
  },
);

it("synthesizes terminal health when the final model request becomes stale", async ({ signal }) => {
  const config = { agents: { defaults: { utilityModel: "openai/gpt-a" } } };
  const model = createDeferred<ReturnType<typeof message>>();
  const harness = createHarness({
    config,
    completeModel: vi.fn(() => model.promise),
  });
  await preamble(harness, "Running tests");
  await emitEvent(harness, "lifecycle", { phase: "end", startedAt: 0, endedAt: 40_000 });
  await flushObserver();
  expect(harness.completeModel).toHaveBeenCalledOnce();

  const terminalBroadcast = createDeferred();
  harness.broadcastToConnIds.mockImplementationOnce(() => terminalBroadcast.resolve());
  config.agents.defaults.utilityModel = "openai/gpt-b";
  model.resolve(message("Stale final model", "done"));
  await withinTest(terminalBroadcast.promise, signal);

  expectBroadcast(harness, { headline: "Running tests", health: "done", revision: 2 });
});

it("omits tool result bodies while preserving summarized tool arguments", async () => {
  const harness = createHarness();
  const runtimeDetail = "runtime-detail-that-must-not-leave";
  const commandOutput = "command-output-that-must-not-leave";
  const toolCommand = ["password", "test-password"].join("=");

  await emitEvent(harness, "lifecycle", { phase: "start" });
  await emitEvent(harness, "tool", {
    phase: "start",
    name: "exec",
    args: { token: "test-token", command: toolCommand, content: runtimeDetail },
  });
  await emitEvent(harness, "tool", {
    phase: "result",
    result: { content: "ok", details: runtimeDetail },
  });
  await emitEvent(harness, "command_output", {
    phase: "end",
    title: "Command",
    status: "failed",
    exitCode: 1,
    output: commandOutput,
  });
  await emitEvent(harness, "tool", { phase: "start", name: "read", args: { path: "a" } });
  await emitEvent(harness, "tool", { phase: "start", name: "read", args: { path: "b" } });

  await advance(12_000);
  const prompt = String(harness.completeModel.mock.calls[0]?.[0]?.prompt);
  expect(prompt).not.toContain("test-token");
  expect(prompt).not.toContain(runtimeDetail);
  expect(prompt).not.toContain(commandOutput);
  expect(prompt).toContain(toolCommand);
});

it("accepts a second assessment when the model echoes the previous digest", async () => {
  const firstAssessment = {
    headline: "Checking the fix",
    assessment: "Tests are passing.",
    health: "on-track" as const,
  };
  const completeModel = vi.fn(async ({ prompt }: { prompt: string }) => {
    const { previousDigest } = JSON.parse(prompt) as {
      previousDigest: typeof firstAssessment | null;
    };
    return modelMessage(previousDigest ?? firstAssessment);
  });
  const harness = createHarness({ completeModel });
  await startAndAddToolNotes(harness.observer);
  await advance(12_000);
  expectBroadcast(harness, { ...firstAssessment, revision: 1 });

  await addToolNotes(harness);
  await advance(12_000);
  expectBroadcast(harness, { ...firstAssessment, revision: 2 });
  expect(completeModel).toHaveBeenCalledTimes(2);
  const secondRequest = JSON.parse(completeModel.mock.calls[1]?.[0].prompt ?? "{}") as {
    previousDigest?: unknown;
  };
  expect(secondRequest.previousDigest).toEqual(firstAssessment);
});

it("coalesces live completions and cancels in-flight work for the terminal digest", async ({
  signal,
}) => {
  const first = createDeferred<ReturnType<typeof message>>();
  const second = createDeferred<ReturnType<typeof message>>();
  const completeModel = vi
    .fn(async () => message("Continuing the work"))
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  const harness = createHarness({ completeModel });
  try {
    await startAndAddToolNotes(harness.observer);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(completeModel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(completeModel).toHaveBeenCalledOnce();

    await addToolNotes(harness);
    await vi.advanceTimersByTimeAsync(9_000);

    first.resolve(message("Starting the work"));
    await flushObserver();
    expect(completeModel).toHaveBeenCalledOnce();
    await advance(3_000);
    expect(completeModel).toHaveBeenCalledTimes(2);
    const terminalPublished = createDeferred();
    harness.broadcastToConnIds.mockImplementationOnce(() => terminalPublished.resolve());
    await emitEvent(harness, "lifecycle", { phase: "end", endedAt: 30_000 });
    expect(harness.completeModel.mock.calls[1]?.[0]?.abortSignal?.aborted).toBe(true);
    await flushObserver();
    expect(completeModel).toHaveBeenCalledTimes(2);
    second.resolve(message("Canceled live result"));
    await withinTest(terminalPublished.promise, signal);
    expect(completeModel).toHaveBeenCalledTimes(3);
    expectBroadcast(harness, { health: "done" });
  } finally {
    first.resolve(message("Cleanup"));
    second.resolve(message("Cleanup"));
    await harness.observer.disposeAsync();
    activeHarnesses.delete(harness);
  }
});

it("suspends when hidden and resumes on the next event after becoming visible", async () => {
  const harness = createHarness();
  await startAndAddToolNotes(harness.observer);
  await advance(12_000);
  expect(harness.completeModel).toHaveBeenCalledOnce();

  harness.observer.setConnectionVisibility("conn-1", false);
  expect(harness.observer.getCompanionSnapshot("agent:main:session-1").notes).toEqual([]);
  await addToolNotes(harness);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(harness.completeModel).toHaveBeenCalledOnce();

  harness.observer.setConnectionVisibility("conn-1", true);
  await addToolNotes(harness);
  await advance(12_000);

  expect(harness.completeModel).toHaveBeenCalledTimes(2);
});

it("widens only critical health transitions to hidden session-list subscribers", async () => {
  const healths = ["stuck", "stuck", "on-track", "stuck", "done", "failed"] as const;
  const completeModel = vi.fn(async () => {
    const health = healths[completeModel.mock.calls.length - 1] ?? "on-track";
    return modelMessage({ headline: `Health: ${health}`, health });
  });
  const harness = createHarness({ completeModel });
  harness.sessionEventSubscribers.subscribe("conn-background");

  await startAndAddToolNotes(harness.observer);
  for (const [index, critical] of [true, false, false, true, false, false].entries()) {
    if (index) {
      await addToolNotes(harness);
    }
    await advance(12_000);
    expect(harness.broadcastToConnIds.mock.calls.at(-1)?.[2]).toEqual(
      new Set(critical ? ["conn-1", "conn-background"] : ["conn-1"]),
    );
  }
  expect(completeModel).toHaveBeenCalledTimes(6);
});

it("retries unparseable model JSON and enforces the accepted digest's string caps", async () => {
  const completeModel = vi
    .fn()
    .mockResolvedValueOnce({ ...modelMessage({}), text: "nope" })
    .mockResolvedValueOnce(
      modelMessage({ headline: "h".repeat(140), assessment: "a".repeat(400), health: "on-track" }),
    );
  const harness = createHarness({ completeModel });
  await startAndAddToolNotes(harness.observer);
  await advance(12_000);

  expect(completeModel).toHaveBeenCalledTimes(2);
  expect(harness.broadcastToConnIds).toHaveBeenCalledOnce();
  expectBroadcast(harness, { headline: "h".repeat(120), assessment: "a".repeat(320) }, 0);
});

it("publishes plan progress only from the run's own plan", async () => {
  const completeModel = vi.fn(async () =>
    modelMessage({
      headline: "Working",
      health: "on-track",
      planProgress: { completed: 1, total: 1 },
    }),
  );
  const harness = createHarness({ completeModel });
  await startAndAddToolNotes(harness.observer);
  await advance(12_000);
  expect(lastDigest(harness)).not.toHaveProperty("planProgress");
  expect(harness.persistDigest.mock.calls.at(-1)?.[0]?.digest).not.toHaveProperty("planProgress");

  await emitEvent(harness, "plan", {
    steps: [
      { step: "Read logs", status: "completed" },
      { step: "Fix config", status: "in_progress" },
      { step: "Verify", status: "pending" },
    ],
  });
  await addToolNotes(harness);
  await advance(12_000);
  expect(completeModel).toHaveBeenCalledTimes(2);
  const nextRequest = JSON.parse(String(harness.completeModel.mock.calls[1]?.[0]?.prompt));
  expect(nextRequest.previousDigest).not.toHaveProperty("planProgress");
  expect(nextRequest.planProgress).toEqual({ completed: 1, total: 3 });
  expect(lastDigest(harness)?.planProgress).toEqual({ completed: 1, total: 3 });
});

it("demotes the least recently active model while retaining preamble state", async () => {
  const harness = createHarness();
  for (let index = 0; index < 7; index += 1) {
    const sessionKey = `agent:main:session-${index}`;
    harness.subscribers.subscribe(`conn-${index}`, sessionKey)?.commit();
    declareObserverVisibility(harness.observer, `conn-${index}`);
    vi.setSystemTime(index);
    await startAndAddToolNotes(harness.observer, { runId: `run-${index}`, sessionKey });
  }

  await advance(12_000);
  const sessions = harness.broadcastToConnIds.mock.calls.map(
    (call) => (call[1] as SessionObserverDigest).sessionKey,
  );
  expect(sessions).toHaveLength(6);
  expect(sessions).not.toContain("agent:main:session-0");

  const beforePreamble = harness.broadcastToConnIds.mock.calls.length;
  const demoted = { runId: "run-0", sessionKey: "agent:main:session-0" };
  await preamble(harness, "Checking files", demoted);
  await vi.advanceTimersByTimeAsync(100);
  await preamble(harness, "Running", demoted);
  await preamble(harness, "Running tests", demoted);
  expect(harness.broadcastToConnIds).toHaveBeenCalledTimes(beforePreamble + 1);
  await vi.advanceTimersByTimeAsync(1_900);
  expect(harness.broadcastToConnIds).toHaveBeenCalledTimes(beforePreamble + 2);
  expect(lastDigest(harness)?.headline).toBe("Running tests");
});

it("preserves revisions across active and dormant run rollover", async () => {
  const harness = createHarness();
  await startAndAddToolNotes(harness.observer);
  await vi.advanceTimersByTimeAsync(12_000);
  await addToolNotes(harness);
  await advance(12_000);

  await startAndAddToolNotes(harness.observer, { runId: "run-2" });
  await emitEvent(harness, "lifecycle", { phase: "end", endedAt: 30_000 });
  await vi.advanceTimersByTimeAsync(12_000);
  harness.subscribers.unsubscribe("conn-1", "agent:main:session-1");
  await emitEvent(harness, "lifecycle", { phase: "start" }, { runId: "run-3" });
  harness.subscribers.subscribe("conn-2", "agent:main:session-1")?.commit();
  declareObserverVisibility(harness.observer, "conn-2");
  await addToolNotes(harness, "run-3");
  await advance(12_000);

  const revisions = harness.broadcastToConnIds.mock.calls.map(
    (call) => (call[1] as SessionObserverDigest).revision,
  );
  expect(revisions).toEqual([1, 2, 3, 4]);
});
it("accepts a model digest after the preamble generation advances", async () => {
  const model = createDeferred<ReturnType<typeof message>>();
  const completeModel = vi.fn(() => model.promise);
  const harness = createHarness({ completeModel });
  await emitEvent(harness, "lifecycle", { phase: "start" });
  await vi.advanceTimersByTimeAsync(11_500);
  await preamble(harness, "Checking files");
  await vi.advanceTimersByTimeAsync(500);
  await addToolNotes(harness);
  await flushObserver();
  expect(completeModel).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(100);
  await preamble(harness, "Running focused tests");
  model.resolve(message("Stale model summary"));
  await flushObserver();
  expectBroadcast(harness, { headline: "Stale model summary" });
  await vi.advanceTimersByTimeAsync(1_900);
  expectBroadcast(harness, { headline: "Stale model summary" });
});

it("stops live model attempts at the budget when requests are superseded", async () => {
  const config = { agents: { defaults: { utilityModel: "openai/gpt-a" } } };
  const attempts: ReturnType<typeof createDeferred<ReturnType<typeof message>>>[] = [];
  const completeModel = vi.fn(() => {
    const attempt = createDeferred<ReturnType<typeof message>>();
    attempts.push(attempt);
    return attempt.promise;
  });
  const harness = createHarness({ config, completeModel });
  await startAndAddToolNotes(harness.observer);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(completeModel).toHaveBeenCalledOnce();

  for (let attempt = 1; attempt <= 39; attempt += 1) {
    config.agents.defaults.utilityModel = "openai/gpt-b";
    await emitEvent(harness, "tool", { phase: "start", name: "read", args: { attempt } });
    config.agents.defaults.utilityModel = "openai/gpt-a";
    await emitEvent(harness, "tool", { phase: "start", name: "read", args: { attempt } });
    attempts.at(-1)?.resolve(message("Superseded"));
    await flushObserver();
    if (attempt === 39) {
      break;
    }
    for (let note = 0; note < 4; note += 1) {
      await emitEvent(harness, "tool", { phase: "start", name: "read", args: { attempt, note } });
    }
    await vi.advanceTimersByTimeAsync(12_000);
    expect(completeModel).toHaveBeenCalledTimes(attempt + 1);
  }

  await startAndAddToolNotes(harness.observer, { count: 4 });
  await vi.advanceTimersByTimeAsync(24_000);
  expect(completeModel).toHaveBeenCalledTimes(39);
  completeModel.mockResolvedValue(message("Finished", "done"));
  await emitEvent(harness, "lifecycle", { phase: "end", startedAt: 0, endedAt: Date.now() });
  await flushObserver();
  expect(completeModel).toHaveBeenCalledTimes(40);
  expectBroadcast(harness, { health: "done" });
});

it("disables model work when digest persistence reports a missing entry", async () => {
  const persistDigest = vi.fn(async () => null);
  const unrelated = vi.fn();
  const unrelatedTimer = setTimeout(unrelated, 60_000);
  const { ownedTimers } = createObserverTimerTracker();
  const harness = createHarness({ persistDigest });
  await startAndAddToolNotes(harness.observer);

  await advance(12_000);
  expect(harness.completeModel).toHaveBeenCalledOnce();
  expect(persistDigest).toHaveBeenCalledOnce();
  expect(ownedTimers.size).toBe(0);

  await startAndAddToolNotes(harness.observer, { count: 4 });
  await vi.advanceTimersByTimeAsync(24_000);
  await vi.advanceTimersByTimeAsync(24_000);
  expect(unrelated).toHaveBeenCalledOnce();
  expect(harness.completeModel).toHaveBeenCalledOnce();
  expect(ownedTimers.size).toBe(0);
  await harness.observer.disposeAsync();
  clearTimeout(unrelatedTimer);
});

it.for(["timer", "resolved", "rejected"] as const)(
  "parks cancellation at notification behind an unrelated event: %s",
  async (mode) => {
    const { save, terminal } = exactCancellation();
    let registered = false;
    const model = createDeferred<ReturnType<typeof message>>();
    const h = createHarness({
      subscribe: mode !== "timer",
      broadSubscribe: true,
      ...(mode === "timer" ? { config: { agents: { defaults: { utilityModel: "" } } } } : {}),
      completeModel: vi.fn(() => model.promise),
      observedCancellationSave: (event) =>
        registered && event === terminal ? save.promise : undefined,
    });
    const entered = createDeferred();
    const release = createDeferred();
    let busy: Promise<void> | undefined;
    let delivery: Promise<void> | undefined;
    try {
      if (mode === "timer") {
        await preamble(h, "Current progress");
        await preamble(h, "Obsolete progress");
      } else {
        await startAndAddToolNotes(h.observer, { count: 5 });
        await advance(12_000);
        expect(h.completeModel).toHaveBeenCalledOnce();
      }
      const blockedReader: SessionObserverRead = {
        assertCurrent() {},
        async withRead(consume) {
          entered.resolve();
          await release.promise;
          return consume({ sessionId: "other-session", updatedAt: 0 });
        },
        async persist() {
          return true;
        },
      };
      const capture = observerReads.captureSessionObserverRead;
      vi.spyOn(observerReads, "captureSessionObserverRead").mockImplementation(
        (deps, key, agentId) =>
          key === "agent:main:other" ? blockedReader : capture(deps, key, agentId),
      );
      busy = h.observer.handleEventAsync(
        observerEvent({
          runId: "other-run",
          sessionKey: "agent:main:other",
          stream: "item",
          data: { kind: "preamble", phase: "end", progressText: "Other" },
        }),
      );
      await entered.promise;
      h.readSession.mockClear();
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      delivery = h.observer.handleEventAsync(terminal);
      registered = true;
      if (mode === "resolved") {
        model.resolve(message("Obsolete model"));
      }
      if (mode === "rejected") {
        model.reject(new Error("Late model failure"));
      }
      await advance(mode === "timer" ? 2_100 : 0);
      expect(h.readSession).not.toHaveBeenCalled();
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      expect(h.persistDigest).not.toHaveBeenCalled();
      release.resolve();
      await busy;
      await delivery;
      h.readSession.mockClear();
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      save.reject(new Error("Unconfirmed save"));
      await advance(0);
      expect(h.readSession).not.toHaveBeenCalled();
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      expect(h.persistDigest).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      save.resolve();
      model.resolve(message("Cleanup"));
      await Promise.allSettled([busy, delivery].filter((value) => value !== undefined));
    }
  },
);

it.for([
  { count: 255, dormant: false },
  { count: 256, dormant: false },
  { count: 255, dormant: true },
  { count: 256, dormant: true },
])(
  "retains accepted cancellation through $count unrelated dormant runs (already dormant: $dormant)",
  async ({ count, dormant }) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave,
    });
    try {
      await emitEvent(h, "item", {
        kind: "preamble",
        phase: dormant ? "update" : "end",
        progressText: "Before stop",
      });
      await advance(0);
      expectBroadcast(h, { headline: "Before stop", health: "on-track", revision: 1 });
      expect(h.persistDigest).toHaveBeenCalledTimes(dormant ? 0 : 1);
      if (dormant) {
        h.observer.setConnectionVisibility("conn-1", false);
      }
      await h.observer.handleEventAsync(terminal);
      expect(h.persistDigest).toHaveBeenCalledTimes(dormant ? 0 : 1);
      h.observer.setConnectionVisibility("conn-1", true);
      for (let i = 0; i < count; i++) {
        await emitEvent(
          h,
          "item",
          { kind: "preamble", phase: "end", progressText: "Other" },
          { runId: `other-${i}`, sessionKey: `agent:main:other-${i}` },
        );
      }
      await advance(0);
      h.observer.setConnectionVisibility("conn-1", false);
      h.broadcastToConnIds.mockClear();
      save.resolve();
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      await advance(0);
      const saved = h.persistDigest.mock.calls
        .map(([input]) => input.digest)
        .filter((digest) => digest.runId === terminal.runId);
      expect(saved.map((digest) => digest.health)).toEqual(
        dormant ? ["failed"] : ["on-track", "failed"],
      );
      expect(saved.at(-1)).toMatchObject({
        sessionId: "session-id",
        runId: terminal.runId,
        revision: 2,
        headline: "Before stop",
      });
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    } finally {
      save.resolve();
    }
  },
);

it.for(
  [
    { count: 256, queued: false, outcome: "success" },
    { count: 255, queued: true, outcome: "success" },
    { count: 256, queued: true, outcome: "success" },
    { count: 256, queued: true, outcome: "rejected" },
    { count: 256, queued: true, outcome: "foreign-save" },
    { count: 256, queued: true, outcome: "reset" },
    { count: 256, queued: true, outcome: "successor" },
    { count: 256, queued: true, outcome: "disposed" },
  ].flatMap((entry) =>
    [false, true].map((dormantAtAdmission) => Object.assign({}, entry, { dormantAtAdmission })),
  ),
)(
  "retains a queued dormant snapshot without save authority: $count/$queued/$outcome/$dormantAtAdmission",
  async ({ count, queued, outcome, dormantAtAdmission }) => {
    const { save, terminal } = exactCancellation();
    let registered = false;
    const row = { sessionId: "session-id", updatedAt: 0 };
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      readSession: vi.fn(() => row),
      observedCancellationSave: (event) =>
        registered && event === terminal && outcome !== "foreign-save" ? save.promise : undefined,
    });
    let held: Awaited<ReturnType<typeof holdOtherObserverRead>> | undefined;
    let delivery: Promise<void> | undefined;
    const accepted = new Set<Map<unknown, unknown>>();
    const mapSet: unknown = Object.getOwnPropertyDescriptor(Map.prototype, "set")?.value;
    if (typeof mapSet !== "function") {
      throw new Error("Map.set observation requires its native implementation");
    }
    const setSpy = vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key,
      value,
    ) {
      if (
        key === terminal.runId &&
        value &&
        typeof value === "object" &&
        "event" in value &&
        value.event === terminal
      ) {
        accepted.add(this);
      }
      Reflect.apply(mapSet, this, [key, value]);
      return this;
    });
    try {
      await preamble(h, "Before stop");
      await advance(0);
      expectBroadcast(h, { headline: "Before stop", health: "on-track", revision: 1 });
      expect(h.persistDigest).not.toHaveBeenCalled();
      if (dormantAtAdmission) {
        h.observer.setConnectionVisibility("conn-1", false);
        h.observer.setConnectionVisibility("conn-1", true);
      }
      for (let i = 0; i < count; i++) {
        await emitEvent(
          h,
          "item",
          { kind: "preamble", phase: "end", progressText: "Other" },
          { runId: `other-${i}`, sessionKey: `agent:main:other-${i}` },
        );
      }
      await advance(0);
      if (queued) {
        held = await holdOtherObserverRead(h);
      }
      delivery = h.observer.handleEventAsync(terminal);
      registered = true;
      expect(accepted.size).toBeGreaterThan(0);
      expect([...accepted].some((map) => map.has(terminal.runId))).toBe(true);
      if (!queued) {
        await delivery;
      }
      h.observer.setConnectionVisibility("conn-1", false);
      h.broadcastToConnIds.mockClear();
      held?.release.resolve();
      await held?.busy;
      await delivery;
      await advance(0);
      const saved = () =>
        h.persistDigest.mock.calls
          .map(([input]) => input.digest)
          .filter((digest) => digest.runId === terminal.runId);
      expect(saved()).toEqual([]);
      if (outcome === "reset") {
        row.sessionId = "replacement";
        notifyGatewaySessionReset(terminal.sessionKey!, terminal.agentId!);
        await advance(0);
      } else if (outcome === "successor") {
        await emitEvent(h, "lifecycle", { phase: "start" }, { runId: "successor" });
      } else if (outcome === "disposed") {
        h.observer.dispose();
      }
      if (outcome === "rejected") {
        save.reject(new Error("Unconfirmed cancellation"));
      } else {
        save.resolve();
      }
      await advance(0);
      if (outcome !== "disposed") {
        await h.observer.handleEventAsync(terminal);
        await advance(0);
      }
      if (outcome === "success") {
        expect(saved()).toEqual([
          expect.objectContaining({
            sessionId: "session-id",
            runId: terminal.runId,
            revision: 2,
            headline: "Before stop",
            health: "failed",
          }),
        ]);
      } else {
        expect(saved()).toEqual([]);
      }
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      for (const map of accepted) {
        expect(map.has(terminal.runId)).toBe(false);
      }
    } finally {
      held?.release.resolve();
      save.resolve();
      await Promise.allSettled([held?.busy, delivery].filter((value) => value !== undefined));
      setSpy.mockRestore();
    }
  },
);

it.for(["hidden", "mixed", "rejoined"] as const)(
  "filters cancellation delivery by direct viewer visibility: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const h = createHarness({
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave,
    });
    try {
      if (mode === "mixed") {
        h.sessionEventSubscribers.subscribe("visible");
        h.observer.setConnectionVisibility("visible", true);
      }
      await emitEvent(h, "item", { kind: "preamble", phase: "end", progressText: "Before stop" });
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      h.observer.setConnectionVisibility("conn-1", false);
      if (mode === "rejoined") {
        h.observer.setConnectionVisibility("conn-1", true);
      }
      h.broadcastToConnIds.mockClear();
      save.resolve();
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      await advance(0);
      expect(h.persistDigest.mock.calls.map(([input]) => input.digest.health)).toEqual([
        "on-track",
        "failed",
      ]);
      if (mode === "hidden") {
        expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      } else {
        expect(h.broadcastToConnIds).toHaveBeenCalledOnce();
        expect(h.broadcastToConnIds.mock.calls[0]?.[2]).toEqual(
          new Set([mode === "mixed" ? "visible" : "conn-1"]),
        );
      }
    } finally {
      save.resolve();
    }
  },
);

async function holdOtherObserverRead(h: Harness) {
  const entered = createDeferred();
  const release = createDeferred();
  const reader: SessionObserverRead = {
    assertCurrent() {},
    async withRead(consume) {
      entered.resolve();
      await release.promise;
      return consume({ sessionId: "other-session", updatedAt: 0 });
    },
    async persist() {
      return true;
    },
  };
  const capture = observerReads.captureSessionObserverRead;
  vi.spyOn(observerReads, "captureSessionObserverRead").mockImplementation((deps, key, agentId) =>
    key === "agent:main:other" ? reader : capture(deps, key, agentId),
  );
  const busy = h.observer.handleEventAsync(
    observerEvent({
      runId: "other-run",
      sessionKey: "agent:main:other",
      stream: "item",
      data: { kind: "preamble", phase: "end", progressText: "Other" },
    }),
  );
  await entered.promise;
  return { release, busy };
}

it.for([true, false])(
  "fences a queued first preamble only for its registered cancellation: %s",
  async (registeredSave) => {
    const { save, terminal } = exactCancellation();
    let registered = false;
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave: (event) =>
        registered && event === terminal ? save.promise : undefined,
    });
    const { release, busy } = await holdOtherObserverRead(h);
    let first: Promise<void> | undefined;
    let stop: Promise<void> | undefined;
    try {
      h.readSession.mockClear();
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      first = preamble(h, "Queued first");
      stop = h.observer.handleEventAsync(terminal);
      registered = registeredSave;
      release.resolve();
      await Promise.all([busy, first, stop]);
      await advance(0);
      const reads = h.readSession.mock.calls.filter(([key]) => key === terminal.sessionKey);
      const broadcasts = h.broadcastToConnIds.mock.calls.filter(
        ([, digest]) => digest.runId === terminal.runId,
      );
      if (registeredSave) {
        expect(reads).toHaveLength(0);
        expect(broadcasts).toHaveLength(0);
        expect(
          h.persistDigest.mock.calls.filter(([input]) => input.digest.runId === terminal.runId),
        ).toHaveLength(0);
      } else {
        expect(reads.length).toBeGreaterThan(0);
        expect(broadcasts.at(-1)?.[1]).toMatchObject({
          headline: "Queued first",
          health: "failed",
        });
      }
    } finally {
      release.resolve();
      save.resolve();
      await Promise.allSettled([busy, first, stop].filter((value) => value !== undefined));
    }
  },
);

it.for(["rpc", "timeout"])(
  "preserves the latest pending headline without an exact save: %s",
  async (stopReason) => {
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
    });
    await preamble(h, "First");
    await preamble(h, "Latest");
    expectBroadcast(h, { headline: "First" });
    await emitEvent(h, "lifecycle", {
      phase: "end",
      status: "cancelled",
      aborted: true,
      stopReason,
      startedAt: 0,
      endedAt: 40_000,
    });
    await advance(0);
    expectBroadcast(h, { headline: "Latest", health: "failed" });
    expect(h.persistDigest.mock.calls.at(-1)?.[0].digest).toMatchObject({
      headline: "Latest",
      health: "failed",
    });
  },
);

it.for(["start", "preamble"] as const)(
  "releases retained cancellation when a queued successor is admitted: %s",
  async (mode) => {
    const { save, terminal } = exactCancellation();
    let registered = false;
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave: (event) =>
        registered && event === terminal ? save.promise : undefined,
    });
    await emitEvent(h, "item", {
      kind: "preamble",
      phase: "end",
      progressText: "Old digest",
    });
    await advance(0);
    const retained = new Set<Map<unknown, unknown>>();
    const mapSet: unknown = Object.getOwnPropertyDescriptor(Map.prototype, "set")?.value;
    if (typeof mapSet !== "function") {
      throw new Error("Map.set observation requires its native implementation");
    }
    const setSpy = vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key,
      value,
    ) {
      if (
        key === terminal.runId &&
        value &&
        typeof value === "object" &&
        (("runId" in value && value.runId === terminal.runId) ||
          ("event" in value && value.event === terminal))
      ) {
        retained.add(this);
      }
      Reflect.apply(mapSet, this, [key, value]);
      return this;
    });
    const { release, busy } = await holdOtherObserverRead(h);
    let successor: Promise<void> | undefined;
    let stop: Promise<void> | undefined;
    try {
      successor =
        mode === "start"
          ? emitEvent(h, "lifecycle", { phase: "start" }, { runId: "successor" })
          : emitEvent(
              h,
              "item",
              {
                kind: "preamble",
                phase: "end",
                progressText: "Successor",
              },
              { runId: "successor" },
            );
      stop = h.observer.handleEventAsync(terminal);
      registered = true;
      expect(retained.size).toBeGreaterThan(0);
      expect([...retained].some((map) => map.has(terminal.runId))).toBe(true);
      await advance(2_100);
      release.resolve();
      await Promise.all([busy, successor, stop]);
      save.resolve();
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      await advance(0);
      for (const map of retained) {
        expect(map.has(terminal.runId)).toBe(false);
      }
      expect(
        h.persistDigest.mock.calls.filter(
          ([input]) => input.digest.runId === terminal.runId && input.digest.health === "failed",
        ),
      ).toHaveLength(0);
      if (mode === "preamble") {
        expectBroadcast(h, { headline: "Successor", runId: "successor" });
      }
    } finally {
      release.resolve();
      save.resolve();
      await Promise.allSettled([busy, successor, stop].filter((value) => value !== undefined));
      setSpy.mockRestore();
    }
  },
);

it.for(["same", "other"] as const)(
  "does not publish a parked predecessor after a successor preamble hides: %s session",
  async (scope) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const h = createHarness({
      subscribe: false,
      broadSubscribe: true,
      config: { agents: { defaults: { utilityModel: "" } } },
      observedCancellationSave,
    });
    try {
      await preamble(h, "Old headline");
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      await preamble(h, "New headline", {
        runId: "successor",
        ...(scope === "other" ? { sessionKey: "agent:main:other" } : {}),
      });
      await advance(0);
      expectBroadcast(h, { headline: "New headline", runId: "successor" });
      h.observer.setConnectionVisibility("conn-1", false);
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      save.resolve();
      await advance(0);
      await h.observer.handleEventAsync(terminal);
      await advance(0);
      const old = h.persistDigest.mock.calls
        .map(([input]) => input.digest)
        .filter((d) => d.runId === terminal.runId);
      expect(old.map((d) => d.health)).toEqual(scope === "same" ? [] : ["failed"]);
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    } finally {
      save.resolve();
    }
  },
);

it.for(["confirmed", "rejected", "hidden", "short", "reset", "disposed"] as const)(
  "finishes a watched run without a prior digest behind its exact cancellation save: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    if (mode === "short") {
      terminal.data.endedAt = 29_999;
    }
    const live = createDeferred<ReturnType<typeof message>>();
    const final = createDeferred<ReturnType<typeof message>>();
    const completeModel = vi
      .fn()
      .mockImplementationOnce(() => live.promise)
      .mockImplementationOnce(() => final.promise);
    const row = { sessionId: "session-id", updatedAt: 0 };
    const h = createHarness({
      completeModel,
      observedCancellationSave,
      readSession: vi.fn(() => row),
    });
    h.subscribers.subscribe("hidden", "agent:main:session-1")?.commit();
    try {
      await startAndAddToolNotes(h.observer, { count: 5 });
      await advance(12_000);
      expect(completeModel).toHaveBeenCalledOnce();
      expect(h.persistDigest).not.toHaveBeenCalled();
      await h.observer.handleEventAsync(terminal);
      live.resolve(message("Stale live result"));
      await advance(0);
      expect(completeModel).toHaveBeenCalledTimes(1);
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      if (mode === "hidden") {
        h.observer.setConnectionVisibility("conn-1", false);
      }
      if (mode === "reset") {
        row.sessionId = "replacement";
        notifyGatewaySessionReset("agent:main:session-1", "main");
        await advance(0);
      }
      const closing = mode === "disposed" ? h.observer.disposeAsync() : undefined;
      if (mode === "rejected") {
        save.reject(new Error("unconfirmed save"));
      } else {
        save.resolve();
      }
      await advance(0);
      if (closing) {
        await closing;
      }
      expect(completeModel).toHaveBeenCalledTimes(mode === "confirmed" ? 2 : 1);
      if (mode === "confirmed") {
        expect(completeModel.mock.calls[1]?.[0].prompt).toContain("src/file-0.ts");
        await h.observer.handleEventAsync(terminal);
        expect(h.persistDigest).not.toHaveBeenCalled();
        final.resolve(message("Final assessment"));
        await advance(0);
        expect(h.persistDigest.mock.calls.map(([input]) => input.digest)).toEqual([
          expect.objectContaining({
            runId: terminal.runId,
            sessionId: "session-id",
            health: "failed",
            headline: "Final assessment",
          }),
        ]);
        expect(h.broadcastToConnIds).toHaveBeenCalledTimes(1);
        expect(h.broadcastToConnIds.mock.calls[0]?.[2]).toEqual(new Set(["conn-1"]));
      } else {
        expect(h.persistDigest).not.toHaveBeenCalled();
        expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      }
    } finally {
      save.resolve();
      live.resolve(message("Cleanup"));
      final.resolve(message("Cleanup"));
    }
  },
);

it.for(["later", "covered", "rejected", "hidden"] as const)(
  "updates a watched cancellation assessment only for outstanding notes: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const row: { sessionId: string; updatedAt: number; observerDigest?: SessionObserverDigest } = {
      sessionId: "session-id",
      updatedAt: 0,
    };
    const completeModel = vi
      .fn()
      .mockResolvedValueOnce(message("Reading"))
      .mockResolvedValueOnce(message("Reviewed later activity"));
    const h = createHarness({
      completeModel,
      observedCancellationSave,
      readSession: vi.fn(() => row),
      persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
        row.observerDigest = digest;
        return true;
      }),
    });
    try {
      await startAndAddToolNotes(h.observer);
      await advance(12_000);
      expect(row.observerDigest?.headline).toBe("Reading");
      if (mode !== "covered") {
        await emitEvent(h, "tool", { phase: "start", name: "read", args: { path: "later.ts" } });
      }
      await h.observer.handleEventAsync(terminal);
      expect(completeModel).toHaveBeenCalledTimes(1);
      if (mode === "hidden") {
        h.observer.setConnectionVisibility("conn-1", false);
      }
      if (mode === "rejected") {
        save.reject(new Error("unconfirmed save"));
      } else {
        save.resolve();
      }
      await advance(0);
      expect(completeModel).toHaveBeenCalledTimes(mode === "later" ? 2 : 1);
      if (mode === "later") {
        const prompt = completeModel.mock.calls[1]?.[0].prompt;
        expect(prompt).toContain("later.ts");
        expect(prompt).not.toContain("src/file-0.ts");
      }
      expect(row.observerDigest).toMatchObject({
        headline: mode === "later" ? "Reviewed later activity" : "Reading",
        health: mode === "rejected" ? "on-track" : "failed",
      });
    } finally {
      save.resolve();
    }
  },
);

it.for([0, Infinity])(
  "uses the finite lifecycle start for a late watched Stop: %s",
  async (startedAt) => {
    vi.setSystemTime(35_000);
    const { save, terminal, observedCancellationSave } = exactCancellation();
    terminal.data.startedAt = 1 + startedAt;
    const h = createHarness({ observedCancellationSave });
    try {
      await emitEvent(h, "tool", { phase: "start", name: "read", args: { path: "last.ts" } });
      await h.observer.handleEventAsync(terminal);
      expect(h.completeModel).not.toHaveBeenCalled();
      save.resolve();
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(startedAt === 0 ? 1 : 0);
      if (startedAt === 0) {
        expectBroadcast(h, { runId: terminal.runId, health: "failed" });
      }
    } finally {
      save.resolve();
    }
  },
);

it.for([
  "confirmed",
  "stored",
  "rejected",
  "reset",
  "other-reset",
  "disposed",
  "hidden",
  "broad",
  "no-route",
  "short",
  "no-session-id",
  "different-session",
  "no-terminal-owner",
  "no-revision",
  "other-digest",
  "replaced-at-owner-read",
  "parked-successor",
  "different-terminal-owner",
  "successor",
  "different-writer",
  "not-killed",
] as const)("admits a first-event watched Stop only for its saved owner: %s", async (mode) => {
  vi.setSystemTime(40_000);
  const { save, terminal, observedCancellationSave } = exactCancellation();
  terminal.sessionId = mode === "no-session-id" ? undefined : "session-id";
  if (mode === "short") {
    terminal.data.startedAt = 10_001;
  }
  const row: SessionEntry = {
    sessionId: "session-id",
    lifecycleRevision: "revision-a",
    updatedAt: 0,
    lifecycleRunId: terminal.runId,
  };
  const readSession = vi.fn(() => row);
  if (mode === "replaced-at-owner-read") {
    readSession
      .mockImplementationOnce(() => row)
      .mockImplementation(() => ({
        ...row,
        lifecycleRevision: "revision-b",
        lifecycleRunId: "next-run",
        lastRunId: undefined,
      }));
  }
  const h = createHarness({
    observedCancellationSave,
    readSession,
    ...(mode === "broad" ? { subscribe: false, broadSubscribe: true } : {}),
    ...(mode === "no-route" ? { config: { agents: { defaults: { utilityModel: "" } } } } : {}),
  });
  try {
    await h.observer.handleEventAsync(terminal);
    expect(h.readSession).not.toHaveBeenCalled();
    expect(h.completeModel).not.toHaveBeenCalled();
    row.lifecycleRunId = mode === "successor" ? "next-run" : undefined;
    row.activeWriterRunId = mode === "different-writer" ? "next-writer" : undefined;
    row.lastRunId =
      mode === "no-terminal-owner"
        ? undefined
        : mode === "different-terminal-owner"
          ? "client-alias"
          : terminal.runId;
    row.status = mode === "not-killed" ? "done" : "killed";
    row.updatedAt = 40_000;
    if (mode === "different-session") {
      row.sessionId = "next-session";
    }
    if (mode === "no-revision") {
      row.lifecycleRevision = undefined;
    }
    if (mode === "stored" || mode === "other-digest") {
      row.observerDigest = persistedLiveDigest({
        runId: mode === "stored" ? terminal.runId : "previous-run",
        sessionId: row.sessionId,
        lifecycleRevision: row.lifecycleRevision,
      });
    }
    if (mode === "hidden") {
      h.observer.setConnectionVisibility("conn-1", false);
    }
    if (mode === "parked-successor") {
      await emitEvent(h, "lifecycle", { phase: "start" }, { runId: "next-run" });
      h.observer.setConnectionVisibility("conn-1", false);
      h.observer.setConnectionVisibility("conn-1", true);
    }
    if (mode === "reset") {
      row.lifecycleRevision = "revision-b";
    }
    if (mode === "reset" || mode === "other-reset") {
      notifyGatewaySessionReset(
        mode === "reset" ? "agent:main:session-1" : "agent:main:other",
        "main",
      );
      await advance(0);
    }
    const closing = mode === "disposed" ? h.observer.disposeAsync() : undefined;
    if (mode === "rejected") {
      save.reject(new Error("unconfirmed save"));
    } else {
      save.resolve();
    }
    await advance(0);
    await closing;
    const assessed = mode === "confirmed" || mode === "other-reset" || mode === "other-digest";
    expect(h.completeModel).toHaveBeenCalledTimes(assessed ? 1 : 0);
    expect(h.persistDigest).toHaveBeenCalledTimes(assessed || mode === "stored" ? 1 : 0);
    if (assessed || mode === "stored") {
      expectBroadcast(h, {
        runId: terminal.runId,
        sessionId: row.sessionId,
        lifecycleRevision: row.lifecycleRevision,
        health: "failed",
        ...(mode === "stored" ? { headline: "Still working" } : {}),
        revision: mode === "stored" || mode === "other-digest" ? 8 : 1,
      });
    } else {
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    }
  } finally {
    save.resolve();
  }
});

it("keeps the earlier retained start when the terminal reports a later start", async () => {
  const { save, terminal, observedCancellationSave } = exactCancellation();
  const h = createHarness({ observedCancellationSave });
  try {
    await emitEvent(h, "lifecycle", { phase: "start", startedAt: 0 });
    terminal.data.startedAt = 35_000;
    await h.observer.handleEventAsync(terminal);
    expect(h.completeModel).not.toHaveBeenCalled();
    save.resolve();
    await advance(0);
    expect(h.completeModel).toHaveBeenCalledOnce();
    expectBroadcast(h, { runId: terminal.runId, health: "failed" });
  } finally {
    save.resolve();
  }
});

it.for(["before-selection", "during-completion", "client-alias"] as const)(
  "fences a retained Stop assessment against the durable writer: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const final = createDeferred<ReturnType<typeof message>>();
    const row: SessionEntry = {
      sessionId: "session-id",
      updatedAt: 0,
      lifecycleRevision: "rev-a",
      lifecycleRunId: terminal.runId,
      activeWriterRunId: terminal.runId,
    };
    terminal.sessionId = row.sessionId;
    const h = createHarness({
      observedCancellationSave,
      readSession: vi.fn(() => row),
      completeModel: vi.fn(() => final.promise),
      persistDigest: vi.fn(async () => row.activeWriterRunId === terminal.runId),
    });
    try {
      await emitEvent(h, "tool", { phase: "start", name: "read" });
      h.readSession.mockClear();
      await h.observer.handleEventAsync(terminal);
      expect(h.readSession).not.toHaveBeenCalled();
      row.lifecycleRunId = undefined;
      row.lastRunId = "client-alias";
      row.status = "killed";
      if (mode === "before-selection") {
        row.activeWriterRunId = "next-run";
      }
      save.resolve();
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(mode === "before-selection" ? 0 : 1);
      if (mode === "during-completion") {
        row.lifecycleRunId = "next-run";
        row.activeWriterRunId = "next-run";
        row.status = undefined;
        row.lastRunId = undefined;
      }
      final.resolve(message("Original run"));
      await advance(0);
      if (mode === "client-alias") {
        expectBroadcast(h, { headline: "Original run", health: "failed" });
        expect(h.persistDigest).toHaveBeenCalledOnce();
      } else {
        expect(h.broadcastToConnIds).not.toHaveBeenCalled();
        expect(h.persistDigest).not.toHaveBeenCalled();
      }
    } finally {
      save.resolve();
      final.resolve(message("Cleanup"));
    }
  },
);

it.for(["same-digest", "other-digest", "next-writer"] as const)(
  "terminalizes only the saved digest when a confirmed final loses its viewer: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const final = createDeferred<ReturnType<typeof message>>();
    const row: SessionEntry = {
      sessionId: "session-id",
      lifecycleRevision: "rev-a",
      updatedAt: 0,
      activeWriterRunId: terminal.runId,
      lifecycleRunId: terminal.runId,
    };
    terminal.sessionId = row.sessionId;
    const h = createHarness({
      observedCancellationSave,
      readSession: vi.fn(() => row),
      completeModel: vi
        .fn()
        .mockResolvedValueOnce(message("Saved work"))
        .mockReturnValue(final.promise),
      persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
        row.observerDigest = digest;
        return true;
      }),
    });
    try {
      await startAndAddToolNotes(h.observer);
      await advance(12_000);
      const saved = row.observerDigest;
      expect(saved?.headline).toBe("Saved work");
      await emitEvent(h, "tool", { phase: "start", name: "read" });
      await h.observer.handleEventAsync(terminal);
      row.lifecycleRunId = undefined;
      row.status = "killed";
      row.lastRunId = terminal.runId;
      save.resolve();
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(2);
      if (mode === "other-digest") {
        row.observerDigest = persistedLiveDigest({
          sessionId: row.sessionId,
          lifecycleRevision: row.lifecycleRevision,
          runId: "other-run",
        });
      }
      if (mode === "next-writer") {
        row.activeWriterRunId = "next-run";
      }
      h.persistDigest.mockClear();
      h.broadcastToConnIds.mockClear();
      h.observer.setConnectionVisibility("conn-1", false);
      final.resolve(message("Abandoned assessment"));
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(2);
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      if (mode === "same-digest") {
        expect(h.persistDigest).toHaveBeenCalledOnce();
        expect(row.observerDigest).toMatchObject({
          runId: terminal.runId,
          headline: "Saved work",
          health: "failed",
          revision: saved!.revision + 1,
        });
      } else {
        expect(h.persistDigest).not.toHaveBeenCalled();
      }
    } finally {
      save.resolve();
      final.resolve(message("Cleanup"));
    }
  },
);

it("rechecks the retained writer before broadcasting a reused Stop digest", async () => {
  const { save, terminal, observedCancellationSave } = exactCancellation();
  const row: SessionEntry = {
    sessionId: "session-id",
    lifecycleRevision: "rev-a",
    updatedAt: 0,
    lifecycleRunId: terminal.runId,
    activeWriterRunId: terminal.runId,
  };
  terminal.sessionId = row.sessionId;
  const h = createHarness({
    observedCancellationSave,
    readSession: vi.fn(() => row),
    persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
      row.observerDigest = digest;
      if (digest.health === "failed") {
        row.activeWriterRunId = "next-run";
      }
      return true;
    }),
  });
  try {
    await startAndAddToolNotes(h.observer);
    await advance(12_000);
    expect(row.observerDigest?.health).toBe("on-track");
    h.broadcastToConnIds.mockClear();
    await h.observer.handleEventAsync(terminal);
    row.lifecycleRunId = undefined;
    row.lastRunId = terminal.runId;
    row.status = "killed";
    save.resolve();
    await advance(0);
    expect(row.observerDigest?.health).toBe("failed");
    expect(h.completeModel).toHaveBeenCalledOnce();
    expect(h.broadcastToConnIds).not.toHaveBeenCalled();
  } finally {
    save.resolve();
  }
});

it.for(["before-save", "after-persist"] as const)(
  "fences a first-event stored Stop digest through delivery: %s",
  async (handoff) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const row: SessionEntry = {
      sessionId: "session-id",
      lifecycleRevision: "rev-a",
      updatedAt: 0,
      lastRunId: terminal.runId,
      status: "killed",
      observerDigest: persistedLiveDigest({ sessionId: "session-id", lifecycleRevision: "rev-a" }),
    };
    terminal.sessionId = row.sessionId;
    const h = createHarness({
      observedCancellationSave,
      readSession: vi.fn(() => row),
      persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
        row.observerDigest = digest;
        row.activeWriterRunId = "next-run";
        return true;
      }),
    });
    try {
      await h.observer.handleEventAsync(terminal);
      if (handoff === "before-save") {
        row.activeWriterRunId = "next-run";
      }
      save.resolve();
      await advance(0);
      expect(h.completeModel).not.toHaveBeenCalled();
      expect(h.persistDigest).toHaveBeenCalledTimes(handoff === "before-save" ? 0 : 1);
      expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    } finally {
      save.resolve();
    }
  },
);

it.for(["hidden", "failed-final", "newer-save", "already-failed"] as const)(
  "retires a confirmed Stop above both stored and live revisions: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const final = createDeferred<ReturnType<typeof message>>();
    const row: SessionEntry = {
      sessionId: "session-id",
      lifecycleRevision: "rev-a",
      updatedAt: 0,
      activeWriterRunId: terminal.runId,
    };
    terminal.sessionId = row.sessionId;
    const config = { agents: { defaults: { utilityModel: "openai/gpt-test" } } };
    const h = createHarness({
      config,
      observedCancellationSave,
      readSession: vi.fn(() => row),
      completeModel: vi
        .fn()
        .mockResolvedValueOnce(message("Durable"))
        .mockResolvedValueOnce(message("Live only"))
        .mockReturnValue(final.promise),
      persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
        row.observerDigest = digest;
        return true;
      }),
    });
    try {
      await startAndAddToolNotes(h.observer);
      await advance(12_000);
      await addToolNotes(h);
      await advance(12_000);
      expectBroadcast(h, { revision: 2, headline: "Live only" });
      expect(row.observerDigest).toMatchObject({ revision: 1, headline: "Durable" });
      await emitEvent(h, "tool", { phase: "start", name: "read" });
      await h.observer.handleEventAsync(terminal);
      row.lastRunId = terminal.runId;
      row.status = "killed";
      save.resolve();
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(3);
      h.broadcastToConnIds.mockClear();
      h.persistDigest.mockClear();
      if (mode === "already-failed") {
        row.observerDigest = { ...row.observerDigest!, health: "failed" };
      }
      if (mode === "newer-save") {
        row.observerDigest = persistedLiveDigest({
          sessionId: row.sessionId,
          lifecycleRevision: row.lifecycleRevision,
          headline: "Newer save",
        });
      }
      if (mode === "failed-final") {
        config.agents.defaults.utilityModel = "";
        final.reject(new Error("Final assessment unavailable"));
      } else {
        h.observer.setConnectionVisibility("conn-1", false);
        final.resolve(message("Abandoned assessment"));
      }
      await advance(0);
      const expected = {
        health: "failed" as const,
        headline: mode === "newer-save" ? "Newer save" : "Durable",
        revision: mode === "newer-save" ? 8 : 3,
      };
      expect(h.completeModel).toHaveBeenCalledTimes(3);
      expect(h.persistDigest).toHaveBeenCalledOnce();
      expect(row.observerDigest).toMatchObject(expected);
      if (mode === "failed-final") {
        expectBroadcast(h, expected);
      } else {
        expect(h.broadcastToConnIds).not.toHaveBeenCalled();
      }
    } finally {
      save.resolve();
      final.resolve(message("Cleanup"));
    }
  },
);

it.for(["first", "retained", "matching"] as const)(
  "binds Stop synthesis to the captured receipt lifecycle: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    const row: SessionEntry = {
      sessionId: "session-id",
      lifecycleRevision: "row-revision",
      updatedAt: 0,
      ...(mode === "retained" ? {} : { lastRunId: terminal.runId, status: "killed" as const }),
      observerDigest: persistedLiveDigest({
        sessionId: "session-id",
        lifecycleRevision: "row-revision",
      }),
    };
    terminal.sessionId = row.sessionId;
    const identity = vi
      .spyOn(receipts, "getTerminalCancellationReceiptIdentity")
      .mockImplementation((event) =>
        event === terminal
          ? {
              sessionId: row.sessionId,
              lifecycleRevision: mode === "matching" ? "row-revision" : "saved-revision",
            }
          : undefined,
      );
    const h = createHarness({ observedCancellationSave, readSession: vi.fn(() => row) });
    try {
      if (mode === "retained") {
        await emitEvent(h, "lifecycle", { phase: "start" });
      }
      await h.observer.handleEventAsync(terminal);
      save.resolve();
      await advance(0);
      expect(h.completeModel).not.toHaveBeenCalled();
      expect(h.persistDigest).toHaveBeenCalledTimes(mode === "matching" ? 1 : 0);
      expect(h.broadcastToConnIds).toHaveBeenCalledTimes(mode === "matching" ? 1 : 0);
    } finally {
      identity.mockRestore();
      save.resolve();
    }
  },
);

it("terminalizes the newest same-run digest saved while Stop was parked", async () => {
  const { save, terminal, observedCancellationSave } = exactCancellation();
  const row: SessionEntry = { sessionId: "session-id", lifecycleRevision: "rev-a", updatedAt: 0 };
  terminal.sessionId = row.sessionId;
  const h = createHarness({
    observedCancellationSave,
    readSession: vi.fn(() => row),
    persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
      row.observerDigest = digest;
      return true;
    }),
  });
  try {
    await preamble(h, "Before Stop");
    expectBroadcast(h, { revision: 1, headline: "Before Stop" });
    await h.observer.handleEventAsync(terminal);
    row.observerDigest = persistedLiveDigest({
      sessionId: row.sessionId,
      lifecycleRevision: row.lifecycleRevision,
      headline: "Newer save",
    });
    save.resolve();
    await advance(0);
    expectBroadcast(h, { headline: "Newer save", revision: 8, health: "failed" });
    expect(h.completeModel).not.toHaveBeenCalled();
  } finally {
    save.resolve();
  }
});

it("carries the last live revision across a rejected parked Stop", async () => {
  const { save, terminal, observedCancellationSave } = exactCancellation();
  const row: SessionEntry = { sessionId: "session-id", lifecycleRevision: "rev-a", updatedAt: 0 };
  const h = createHarness({
    observedCancellationSave,
    readSession: vi.fn(() => row),
    persistDigest: vi.fn(async ({ digest }: PersistDigestParams) => {
      row.observerDigest = digest;
      return true;
    }),
  });
  try {
    await startAndAddToolNotes(h.observer);
    await advance(12_000);
    await addToolNotes(h);
    await advance(12_000);
    expectBroadcast(h, { revision: 2 });
    expect(row.observerDigest?.revision).toBe(1);
    await h.observer.handleEventAsync(terminal);
    h.broadcastToConnIds.mockClear();
    save.reject(new Error("Unconfirmed save"));
    await advance(0);
    expect(h.broadcastToConnIds).not.toHaveBeenCalled();
    await preamble(h, "Next run", { runId: "next-run" });
    expectBroadcast(h, { revision: 3, headline: "Next run", runId: "next-run" });
  } finally {
    save.resolve();
  }
});

it.for(["same-run", "zero-start", "other-writer", "no-owner"] as const)(
  "uses the confirmed row start for a late retained RPC Stop: %s",
  async (mode) => {
    vi.setSystemTime(35_000);
    const { save, terminal, observedCancellationSave } = exactCancellation();
    terminal.data.startedAt = 0;
    terminal.sessionId = "session-id";
    const row: SessionEntry = {
      sessionId: terminal.sessionId,
      lifecycleRevision: "rev-a",
      lifecycleRunId: terminal.runId,
      updatedAt: 35_000,
    };
    const h = createHarness({ observedCancellationSave, readSession: vi.fn(() => row) });
    try {
      await emitEvent(h, "tool", { phase: "start", name: "read" });
      vi.setSystemTime(40_000);
      h.readSession.mockClear();
      await h.observer.handleEventAsync(terminal);
      expect(h.readSession).not.toHaveBeenCalled();
      expect(h.completeModel).not.toHaveBeenCalled();
      row.lifecycleRunId = undefined;
      row.lastRunId = mode === "no-owner" ? undefined : terminal.runId;
      row.startedAt = mode === "zero-start" ? 0 : 1_000;
      row.status = "killed";
      if (mode === "other-writer") {
        row.activeWriterRunId = "next-run";
      }
      save.resolve();
      await advance(0);
      const count = mode === "same-run" ? 1 : 0;
      expect(h.completeModel).toHaveBeenCalledTimes(count);
      expect(h.persistDigest).toHaveBeenCalledTimes(count);
      expect(h.broadcastToConnIds).toHaveBeenCalledTimes(count);
      if (count) {
        expectBroadcast(h, { runId: terminal.runId, health: "failed" });
      }
    } finally {
      save.resolve();
    }
  },
);

it.for(["unknown", "short", "long"] as const)(
  "ignores the unknown RPC start when assessing a stopped run: %s",
  async (mode) => {
    const { save, terminal, observedCancellationSave } = exactCancellation();
    terminal.sessionId = "session-id";
    terminal.data.startedAt = 0;
    const row: SessionEntry = {
      sessionId: terminal.sessionId,
      lifecycleRevision: "rev",
      updatedAt: 40_000,
      status: "killed",
      lastRunId: terminal.runId,
      startedAt: mode === "long" ? 1_000 : mode === "short" ? 35_000 : undefined,
    };
    const h = createHarness({ observedCancellationSave, readSession: vi.fn(() => row) });
    try {
      await h.observer.handleEventAsync(terminal);
      save.resolve();
      await advance(0);
      expect(h.completeModel).toHaveBeenCalledTimes(mode === "long" ? 1 : 0);
      expect(h.broadcastToConnIds).toHaveBeenCalledTimes(mode === "long" ? 1 : 0);
    } finally {
      save.resolve();
    }
  },
);

it("does not lengthen a short watched RPC Stop without a captured receipt", async () => {
  vi.setSystemTime(35_000);
  const { terminal } = exactCancellation();
  terminal.data.startedAt = 0;
  const h = createHarness();
  await emitEvent(h, "tool", { phase: "start", name: "read" });
  await h.observer.handleEventAsync(terminal);
  await advance(0);
  expect(h.completeModel).not.toHaveBeenCalled();
  expect(h.broadcastToConnIds).not.toHaveBeenCalled();
});
