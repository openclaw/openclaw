import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { getAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { findReplaySafeRunAbort } from "../transcript-conflict.js";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "../usage-accumulator.js";
import { normalizeEmbeddedRunAttempt } from "./attempt-normalization.js";
import {
  makeAttempt,
  makeNormalizationInput,
  makePromptState,
} from "./attempt-normalization.test-support.js";
import { createEmbeddedRunLaneController } from "./lane-controller.js";
import {
  assertAgentHarnessRunAdmission,
  buildContextEngineCompactionSessionTarget,
} from "./session-bootstrap.js";
import { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";

it.each(["safe", "effectful", "opaque", "prior-effect", "refresh"] as const)(
  "retains only positive whole-run replay evidence on caller cancellation: %s",
  async (kind) => {
    const input = makeNormalizationInput(
      makeAttempt({
        replayMetadata:
          kind === "opaque"
            ? undefined
            : {
                replaySafe: kind !== "effectful",
                hadPotentialSideEffects: kind === "effectful",
              },
      }),
    );
    input.replayState.hadPotentialSideEffects = kind === "prior-effect";
    input.runInput.runParams.pluginRuntimeRefreshContinuation =
      kind === "refresh" ? true : undefined;
    const controller = new AbortController();
    const reason = createAgentRunDirectAbortError("rpc");
    input.runInput.laneController.throwIfAborted = () => controller.signal.throwIfAborted();
    controller.abort(reason);
    const failure = await normalizeEmbeddedRunAttempt(input).catch((error: unknown) => error);
    expect(Boolean(findReplaySafeRunAbort(failure))).toBe(kind === "safe");
    expect(failure).toMatchObject({ name: "AbortError", message: reason.message });
    expect(findReplaySafeRunAbort(reason)).toBeUndefined();
  },
);

const fixedStoreConfig = {
  agents: {
    ownership: "explicit" as const,
    defaults: { sessionStore: { agentId: "ops" } },
    entries: { ops: {}, research: {} },
  },
  session: { store: "/tmp/shared-sessions.json" },
};
const mainTarget = (sessionId = "session-before") => ({
  agentId: "main",
  sessionId,
  sessionKey: "agent:main:main",
  storePath: "/tmp/sessions.json",
});

type SessionReaders = typeof import("../../../config/sessions/session-entry-read-runtime.js");
const sessionReaderMocks = vi.hoisted(() => ({
  readSessionEntrySummariesInWorker: vi.fn<SessionReaders["readSessionEntrySummariesInWorker"]>(),
  readSessionEntryInWorker: vi.fn<SessionReaders["readSessionEntryInWorker"]>(),
  readSessionEntryReadOnlyInWorker: vi.fn<SessionReaders["readSessionEntryReadOnlyInWorker"]>(),
}));

// mock-isolation: Keep normalization entry fixtures outside the session database.
vi.mock("../../../config/sessions/session-entry-read-runtime.js", () => sessionReaderMocks);

// mock-isolation: Normalization fixtures control transcript lookup and persistence without starting storage.
vi.mock("../../../config/sessions/session-accessor.js", () => ({
  findTranscriptEvent: vi.fn(async () => undefined),
  patchSessionEntryCore: vi.fn(async () => null),
  updateSessionEntry: vi.fn(async () => undefined),
}));

beforeEach(() => {
  sessionReaderMocks.readSessionEntrySummariesInWorker.mockReset().mockResolvedValue([]);
  sessionReaderMocks.readSessionEntryInWorker.mockReset().mockResolvedValue(undefined);
  sessionReaderMocks.readSessionEntryReadOnlyInWorker.mockReset().mockResolvedValue(undefined);
});

it.each([
  { input: 240, output: 30, total: 270 },
  { input: 0, output: 0, total: 0, usageReport: { state: "available" } },
] as const)("keeps the measured retry despite incomplete attempt billing: %j", async (measured) => {
  const totals = createUsageAccumulator();
  mergeUsageIntoAccumulator(totals, { usageReport: { state: "unavailable" } });
  mergeUsageIntoAccumulator(totals, measured);
  const input = makeNormalizationInput(
    makeAttempt({
      terminal: { kind: "failed", source: "prompt", error: new Error("retry failed") },
      attemptUsage: toNormalizedUsage(totals),
      promptCache: { lastCallUsage: measured },
    }),
  );
  expect(await normalizeEmbeddedRunAttempt(input)).toMatchObject({
    action: "proceed",
    lastRunPromptUsage: measured,
  });
  expect(toNormalizedUsage(input.usageAccumulator)).toEqual({
    usageReport: { state: "unavailable" },
    contextUsage: { state: "unavailable" },
  });
});

it.each([
  { available: true, compactions: 0, tokens: 123 },
  { available: false, compactions: 0, tokens: undefined },
  { available: true, compactions: 1, tokens: 123 },
])(
  "records the native producer's ordered terminal context: %j",
  async ({ available, compactions, tokens }) => {
    const input = makeNormalizationInput(
      makeAttempt({
        compactionCount: compactions,
        promptCache: { lastCallUsage: { input: 240, output: 30, total: 270 } },
        attemptUsage: {
          input: 9000,
          output: 500,
          usageReport: { state: available ? "available" : "unavailable" },
          contextUsage: available
            ? { state: "available", promptTokens: 100, totalTokens: 123 }
            : { state: "unavailable" },
        },
      }),
    );
    vi.spyOn(input.preparedRuntime, "snapshot").mockReturnValue({
      ...input.preparedRuntime.snapshot(),
      pluginHarnessOwnsTransport: true,
    });
    expect(await normalizeEmbeddedRunAttempt(input)).toMatchObject({
      lastRunPromptUsage: input.dispatchedAttempt.rawAttempt.attemptUsage,
    });
    expect(input.contextRecoveryState.currentContextSnapshot).toEqual({ tokens });
  },
);

it.each([0, 2])(
  "retains compaction facts when parent Stop arrives during persistence (%s ingress records)",
  async (recordedCompactionCount) => {
    const persistence = createDeferred();
    const controller = new AbortController();
    const generation = getAgentEventLifecycleGeneration();
    const params = {
      abortSignal: controller.signal,
      prompt: "Stop while persisting",
      runId: "normalization-stop",
      sessionId: "normalization-stop",
      sessionFile: "agent:main:normalization-stop",
      timeoutMs: 30_000,
      workspaceDir: "/tmp",
    };
    const laneController = createEmbeddedRunLaneController({
      getParams: () => params,
      getLifecycleGeneration: () => generation,
      initialQueuedLifecycleGeneration: generation,
      globalLane: "normalization-stop-global",
      setParams: vi.fn(),
      setLifecycleGeneration: vi.fn(),
    });
    const cancelled = new Error("cancelled while user persistence was pending");
    const input = makeNormalizationInput(
      makeAttempt({ compactionCount: 2, compactionTokensAfter: 40.9 }),
      makePromptState(() => persistence.promise),
    );
    input.runInput.runParams = params;
    input.runInput.laneController = laneController;
    input.recordedCompactionCount = recordedCompactionCount;
    input.sessionPromptState.activePrompt.persisted = true;
    const contextRecoveryState = input.contextRecoveryState;
    contextRecoveryState.autoCompactionCount = recordedCompactionCount;
    contextRecoveryState.lastCompactionTokensAfter = recordedCompactionCount > 0 ? 60 : undefined;
    const normalization = normalizeEmbeddedRunAttempt(input);

    controller.abort(cancelled);
    persistence.resolve();
    await expect(normalization).rejects.toBe(cancelled);
    expect(contextRecoveryState).toMatchObject({
      autoCompactionCount: 2,
      lastCompactionTokensAfter: recordedCompactionCount > 0 ? 60 : 40,
    });
  },
);

it("tells the user to check completed work when the idle limit stops the run", async () => {
  const input = makeNormalizationInput(
    makeAttempt({ terminal: { kind: "timeout", phase: "prompt", source: "idle", aborted: true } }),
  );
  input.idleTimeoutBreakerState.consecutiveIdleTimeoutsBeforeOutput = 4;
  expect(await normalizeEmbeddedRunAttempt(input)).toMatchObject({
    action: "complete",
    result: {
      payloads: [{ text: expect.stringContaining("check any completed work"), isError: true }],
      meta: {
        error: { kind: "retry_limit" },
        modelFallbackStopReason: "idle_timeout_circuit_breaker",
      },
    },
  });
});

describe("buildContextEngineCompactionSessionTarget", () => {
  it.each([
    {
      sessionFile: "sqlite:main:marker-session:/tmp/sessions.json",
      sessionId: "stale-outer-session",
      expected: { agentId: "main", sessionId: "marker-session", storePath: "/tmp/sessions.json" },
    },
    {
      agentId: "worker",
      config: {
        agents: { ownership: "explicit" as const, entries: { main: {}, worker: {} } },
        session: { store: "/tmp/{agentId}/sessions.json" },
      },
      sessionFile: "compat-session",
      sessionId: "compat-session",
      expected: {
        agentId: "worker",
        sessionId: "compat-session",
        storePath: "/tmp/worker/sessions.json",
      },
    },
    {
      sessionFile: "",
      sessionId: "previous-session",
      sessionTarget: {
        agentId: "main",
        sessionId: "adopted-session",
        storePath: "/tmp/sessions.json",
      },
      expected: { agentId: "main", sessionId: "adopted-session", storePath: "/tmp/sessions.json" },
    },
  ])("resolves target without inventing a session key: %j", async ({ expected, ...input }) => {
    expect(await buildContextEngineCompactionSessionTarget(input)).toEqual(expected);
  });

  it("rejects a partial target that conflicts with the fixed-store owner", async () => {
    await expect(
      buildContextEngineCompactionSessionTarget({
        config: fixedStoreConfig,
        sessionFile: "global",
        sessionId: "ops-session",
        sessionKey: "global",
        sessionTarget: {
          agentId: "research",
          sessionId: "ops-session",
          sessionKey: "global",
        },
      }),
    ).rejects.toThrow(/belongs to "ops"/u);
  });
});

describe("fixed-store session bootstrap", () => {
  it("carries the persisted owner into harness admission", async () => {
    await assertAgentHarnessRunAdmission({
      config: fixedStoreConfig,
      sessionId: "ops-session",
      sessionKey: "global",
    } as never);

    expect(sessionReaderMocks.readSessionEntryInWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "ops",
        sessionKey: "global",
        storePath: "/tmp/shared-sessions.json",
      }),
      expect.any(Function),
    );
  });
});

describe("createEmbeddedRunSessionPromptState", () => {
  it("keeps the admitted writer fence private across context-engine target adoption", async () => {
    await using state = await createEmbeddedRunSessionPromptState({
      runParams: {
        agentId: "main",
        prompt: "hello",
        runId: "run-b",
        sessionFile: "agent:main:main",
        sessionId: "session-before",
        sessionKey: "agent:main:main",
        sessionTarget: {
          ...mainTarget(),
          expectedLifecycleRevision: "revision-a",
          expectedWriterRunId: "run-b",
        },
        timeoutMs: 30_000,
        workspaceDir: "/tmp",
      } as never,
      lifecycleGeneration: "generation-a",
      onInterrupt: () => {},
      resolvedSessionKey: "agent:main:main",
      sessionAgentId: "main",
    });

    state.sessionTarget = mainTarget("session-after");

    expect(state.sessionTarget).not.toHaveProperty("expectedWriterRunId");
    expect(state.sessionWriterFence).toEqual({
      expectedLifecycleRevision: "revision-a",
      expectedWriterRunId: "run-b",
    });
  });
});

function promptState() {
  return {
    ...makePromptState(),
    sessionId: "session-before",
    sessionFile: "agent:main:main",
    sessionTarget: mainTarget(),
    adoptSessionId: vi.fn(),
  };
}

function adopt(
  state: ReturnType<typeof promptState>,
  sessionFileUsed?: string,
  assertCurrent: () => void = vi.fn(),
) {
  const input = makeNormalizationInput(
    makeAttempt({ sessionIdUsed: "session-after", sessionFileUsed }),
    state,
  );
  input.runInput.laneController.throwIfAborted = assertCurrent;
  return normalizeEmbeddedRunAttempt(input);
}

describe("normalizeEmbeddedRunAttempt session identity", () => {
  const bindingChanged = "successor target changed the active session binding";
  const inconsistent = /successor (identity is inconsistent|files are unsupported)/u;
  it.each(["marker", "key"] as const)(
    "waits for a %s lookup and preserves caller authority and the active binding",
    async (kind) => {
      for (const outcome of ["ready", "revoked", "binding-changed", "rejected"] as const) {
        const state = promptState();
        if (kind === "key") {
          state.sessionFile = "sqlite:main:session-before:/tmp/sessions.json";
        }
        const previousFile = state.sessionFile;
        const started = createDeferred();
        const gate = createDeferred();
        const failure = new Error(`identity read ${outcome}`);
        const controller = new AbortController();
        const assertCurrent = () => controller.signal.throwIfAborted();
        state.activePrompt.persisted = true;
        const entry = { sessionId: "session-after", updatedAt: 2 };
        sessionReaderMocks.readSessionEntrySummariesInWorker.mockImplementationOnce(async () => {
          started.resolve();
          await gate.promise;
          return [{ sessionKey: "agent:main:main", entry }];
        });
        sessionReaderMocks.readSessionEntryReadOnlyInWorker.mockImplementationOnce(
          async (_scope, _assertCurrent) => {
            started.resolve();
            await gate.promise;
            return entry;
          },
        );
        const pending = adopt(
          state,
          kind === "marker" ? "sqlite:main:session-after:/tmp/sessions.json" : "agent:main:main",
          assertCurrent,
        );
        await awaitGateBeforeSettlement(started.promise, pending, "identity read was skipped");
        expect(state.adoptSessionId).not.toHaveBeenCalled();
        expect(state.sessionFile).toBe(previousFile);
        if (outcome === "revoked") {
          controller.abort(failure);
        } else if (outcome === "binding-changed") {
          state.sessionTarget.sessionKey = "agent:main:replacement";
        }
        if (outcome === "rejected") {
          gate.reject(failure);
        } else {
          gate.resolve();
        }
        if (outcome === "ready") {
          await pending;
          expect(state.adoptSessionId).toHaveBeenCalledWith("session-after");
          expect(state.sessionTarget.sessionId).toBe("session-after");
        } else {
          if (outcome === "binding-changed") {
            await expect(pending).rejects.toThrow("changed the active session binding");
          } else {
            await expect(pending).rejects.toBe(failure);
          }
          expect(state.adoptSessionId).not.toHaveBeenCalled();
          expect(state.sessionFile).toBe(previousFile);
          expect(state.sessionTarget.sessionId).toBe("session-before");
        }
        sessionReaderMocks.readSessionEntrySummariesInWorker.mockReset();
        sessionReaderMocks.readSessionEntryReadOnlyInWorker.mockReset();
      }
    },
  );

  it("rebinds a legacy SQLite marker successor over the retained active entry", async () => {
    sessionReaderMocks.readSessionEntrySummariesInWorker.mockResolvedValue([
      { sessionKey: "agent:main:main", entry: { sessionId: "session-before", updatedAt: 1 } },
    ]);
    const state = promptState();

    await adopt(state, "sqlite:main:session-after:/tmp/sessions.json");

    expect(state.sessionTarget).toEqual(mainTarget("session-after"));
  });

  it.each([
    ["sqlite:main:session-after:/tmp/sessions.json", true, bindingChanged],
    ["sqlite:main:session-after:/tmp/other-sessions.json", false, bindingChanged],
    ["sqlite:other:session-after:/tmp/sessions.json", false, inconsistent],
    ["agent:other:main", false, inconsistent],
  ] as const)(
    "rejects an incompatible successor %s (mapped=%s)",
    async (sessionFileUsed, mapped, error) => {
      if (mapped) {
        sessionReaderMocks.readSessionEntrySummariesInWorker.mockResolvedValue([
          { sessionKey: "agent:main:main", entry: { sessionId: "session-before", updatedAt: 1 } },
          { sessionKey: "agent:main:other", entry: { sessionId: "session-after", updatedAt: 2 } },
        ]);
      }
      await expect(adopt(promptState(), sessionFileUsed)).rejects.toThrow(error);
    },
  );

  it("refreshes a legacy marker for an id-only successor", async () => {
    const state = promptState();
    state.sessionFile = "sqlite:main:session-before:/tmp/sessions.json";

    await adopt(state);

    expect(state.sessionFile).toBe("sqlite:main:session-after:/tmp/sessions.json");
    expect(state.sessionTarget).toMatchObject({ sessionId: "session-after" });
  });

  it("does not adopt a foreground successor from a detached attempt", async () => {
    const state = promptState();
    const input = makeNormalizationInput(
      makeAttempt({
        sessionIdUsed: "foreground-session",
        sessionFileUsed: "sqlite:main:foreground-session:/tmp/sessions.json",
      }),
      state,
    );
    input.runInput.runParams.sessionPersistence = "detached";

    expect(await normalizeEmbeddedRunAttempt(input)).toMatchObject({ action: "proceed" });

    expect(sessionReaderMocks.readSessionEntrySummariesInWorker).not.toHaveBeenCalled();
    expect(sessionReaderMocks.readSessionEntryReadOnlyInWorker).not.toHaveBeenCalled();
    expect(state.adoptSessionId).not.toHaveBeenCalled();
    expect(state.sessionId).toBe("session-before");
    expect(state.sessionFile).toBe("agent:main:main");
    expect(state.sessionTarget).toEqual(mainTarget());
  });
});
