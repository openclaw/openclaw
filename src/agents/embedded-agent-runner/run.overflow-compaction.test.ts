import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../context-engine/host-compat.js";
import { buildContextEngineRuntimeSettings } from "../../context-engine/runtime-settings.js";
import type {
  ContextEngine,
  ContextEngineRuntimeContext,
  ContextEngineSessionTarget,
} from "../../context-engine/types.js";
import { getAgentRunLifecycleGeneration } from "../../infra/agent-run-registry.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import {
  prepareSystemAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import {
  compactEmbeddedRunForRecovery as compactForRecovery,
  createEmbeddedRunCompactionRuntime,
  type EmbeddedRunCompactionRecoveryInput,
} from "./run/compaction-runtime.js";
import { createEmbeddedRunContextRecoveryState } from "./run/context-recovery-state.js";
import type { PreparedEmbeddedRunInput } from "./run/execution-context.js";
import { createEmbeddedRunSessionPromptState } from "./run/session-prompt-state.js";
import { createUsageAccumulator } from "./usage-accumulator.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const admissions: PreparedAgentRunAdmission[] = [];
afterEach(() => {
  for (const admission of admissions.splice(0)) {
    admission.close();
  }
});
const completionMocks = vi.hoisted(() => ({
  acquireSimpleCompletionModelForAgent:
    vi.fn<typeof import("../simple-completion-runtime.js").acquireSimpleCompletionModelForAgent>(),
  completeWithPreparedSimpleCompletionModel: vi.fn(),
  resolveSimpleCompletionSelectionForAgent: vi.fn(),
}));
const compactRuntimeMocks = vi.hoisted(() => ({
  compactEmbeddedAgentSessionOnDemand: vi.fn(),
}));

vi.mock("../simple-completion-runtime.js", () => completionMocks);
vi.mock("./compact.runtime.js", () => compactRuntimeMocks);

const baseRunParams = {
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:session-1",
  sessionFile: "agent:main:session-1",
  workspaceDir: "/tmp/workspace",
  prompt: "hello",
  timeoutMs: 30_000,
  runId: "run-1",
} satisfies PreparedEmbeddedRunInput["runParams"];

const recoveryRequest = {
  tokenBudget: 200_000,
  diagId: "diag-1",
} satisfies Parameters<typeof compactForRecovery>[1];

function makeContextEngine(
  compact: ContextEngine["compact"] | ReturnType<typeof vi.fn> = vi.fn(),
  ownsCompaction = true,
): ContextEngine {
  return {
    info: { id: "test", name: "Test", ownsCompaction },
    ingest: vi.fn(),
    assemble: vi.fn(),
    compact,
  } as ContextEngine;
}

function makeRecoveryInput(
  overrides: Partial<EmbeddedRunCompactionRecoveryInput> = {},
): EmbeddedRunCompactionRecoveryInput {
  const runParams: EmbeddedRunCompactionRecoveryInput["runParams"] =
    overrides.runParams ?? baseRunParams;
  return {
    runParams,
    state: createEmbeddedRunContextRecoveryState(),
    assertRecoveryActive: vi.fn(),
    prepareRecoveryOwner: () => ({
      session: {
        id: runParams.sessionId,
        file: runParams.sessionFile ?? runParams.sessionKey ?? runParams.sessionId,
        target: {
          agentId: "main",
          sessionId: runParams.sessionId,
          sessionKey: runParams.sessionKey ?? baseRunParams.sessionKey,
          storePath: path.join(runParams.workspaceDir, "openclaw-agent.sqlite"),
        },
      },
      assertActive: composeSessionSourceAssertion([
        () => {
          runParams.abortSignal?.throwIfAborted();
          overrides.assertRecoveryActive?.();
        },
      ]),
      withTranscriptWrites: async <T>(signal: AbortSignal | undefined, run: () => Promise<T>) => {
        signal?.throwIfAborted();
        return await run();
      },
    }),
    prepareRecoverySession: vi.fn<EmbeddedRunCompactionRecoveryInput["prepareRecoverySession"]>(),
    contextEngine: makeContextEngine(),
    genericCompactionRecoveryAllowed: true,
    attempt: makeAttemptResult(),
    runtimeAuthPlan: {
      providerForAuth: "openai",
      authProfileProviderForAuth: "openai",
    },
    resolvedSessionKey: runParams.sessionKey ?? baseRunParams.sessionKey,
    sessionAgentId: "main",
    agentDir: "/tmp/agent",
    workspaceDir: "/tmp/workspace",
    modelSelection: { provider: "openai", model: "gpt-5.5", authProfileIdSource: "auto" },
    harnessRuntime: "openclaw",
    thinkLevel: "off",
    resolveContextEnginePluginId: () => undefined,
    buildRuntimeSettings: ({ tokenBudget, degradedReason }) =>
      buildContextEngineRuntimeSettings({
        contextEngineHost: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
        provider: "openai",
        requestedModel: "gpt-5.5",
        resolvedModel: "gpt-5.5",
        promptTokenBudget: tokenBudget,
        degradedReason,
      }),
    onCompactionHookMessages: vi.fn(),
    runOwnsCompactionBeforeHook: vi.fn(async () => {}),
    runOwnsCompactionAfterHook: vi.fn(async () => {}),
    adoptCompactionTranscript: vi.fn(async () => undefined),
    getActiveSession: vi.fn<EmbeddedRunCompactionRecoveryInput["getActiveSession"]>(),
    prepareCompactedTranscriptRetry: vi.fn(async () => {}),
    usageAccumulator: createUsageAccumulator(),
    ...overrides,
  };
}

function recover(
  input: Partial<EmbeddedRunCompactionRecoveryInput> = {},
  request: Partial<Parameters<typeof compactForRecovery>[1]> = {},
) {
  return compactForRecovery(makeRecoveryInput(input), { ...recoveryRequest, ...request });
}

describe("compactEmbeddedRunForRecovery", () => {
  beforeEach(() => vi.resetAllMocks());

  const originalRequest = { role: "user" as const, content: "original request", timestamp: 1 };
  const requestAdmission: UserTurnTranscriptAdmissionReceipt = {
    agentId: "main",
    sessionKey: "agent:main:session-1",
    sessionId: "session-1",
    storePath: "/tmp/workspace/openclaw-agent.sqlite",
    generation: "generation-1",
    entryId: "original-user-entry",
    rawSeq: 1,
    effectiveParentId: null,
    activeMessagePosition: 0,
    logicalTurnId: "turn-1",
    role: "user",
  };

  function recorderWithAdmission(admission?: UserTurnTranscriptAdmissionReceipt) {
    const recorder = createUserTurnTranscriptRecorder({
      message: originalRequest,
      target: () => undefined,
    });
    if (admission) {
      recorder.markRuntimePersisted(originalRequest, admission);
    }
    return recorder;
  }

  it.each(["budget", "overflow"] as const)(
    "exposes the original admitted user entry during forced %s recovery",
    async (reason) => {
      const notification: PersistedUserTurnMessage = {
        role: "user",
        content: "inter-session notification",
        timestamp: 2,
        provenance: { kind: "inter_session" },
      };
      const compact = vi.fn<ContextEngine["compact"]>(async () => ({
        ok: true,
        compacted: false,
      }));
      await recover(
        {
          runParams: {
            ...baseRunParams,
            userTurnTranscriptRecorder: recorderWithAdmission(requestAdmission),
          },
          attempt: makeAttemptResult({
            messagesSnapshot: [originalRequest, notification],
          }),
          contextEngine: makeContextEngine(compact),
        },
        reason === "budget" ? { trigger: "budget" } : {},
      );
      expect(compact).toHaveBeenCalledOnce();
      const params = compact.mock.calls[0]![0];
      expect(params).toMatchObject({
        force: true,
        reason,
        compactionTarget: "budget",
        runtimeContext: { requestFromEntryId: "original-user-entry" },
      });
      expect(readCompactionAccountingRecorder(params.runtimeContext)?.requestFromEntryId).toBe(
        "original-user-entry",
      );
      for (const key of [
        "requestAdmission",
        "admission",
        "userTurnTranscriptRecorder",
        "storePath",
      ]) {
        expect(params.runtimeContext).not.toHaveProperty(key);
      }
    },
  );

  it.each([
    { name: "no recorder" },
    { name: "no receipt", recorder: true },
    { name: "another agent", receipt: { agentId: "other" } },
    { name: "another session key", receipt: { sessionKey: "agent:main:other" } },
    { name: "a stale session ID", receipt: { sessionId: "previous-session" } },
    { name: "another store", receipt: { storePath: "/tmp/other/openclaw-agent.sqlite" } },
    { name: "an empty entry ID", receipt: { entryId: "" } },
    { name: "a blank entry ID", receipt: { entryId: " \t " } },
  ])("omits the public request entry with $name", async ({ receipt, recorder }) => {
    const compact = vi.fn<ContextEngine["compact"]>(async () => ({
      ok: true,
      compacted: false,
    }));
    await recover({
      runParams: {
        ...baseRunParams,
        userTurnTranscriptRecorder: receipt
          ? recorderWithAdmission({ ...requestAdmission, ...receipt })
          : recorder
            ? recorderWithAdmission()
            : undefined,
      },
      contextEngine: makeContextEngine(compact),
    });
    expect(compact).toHaveBeenCalledOnce();
    expect(compact.mock.calls[0]![0].runtimeContext).not.toHaveProperty("requestFromEntryId");
  });

  it("carries locked model, auth, fallback, cache, and overflow facts into compaction", async () => {
    const qualityFacts = { qualityDegraded: true, summaryRefused: true } as const;
    const onAgentEvent = vi.fn();
    const compact = vi.fn<ContextEngine["compact"]>(async () => ({
      ok: true as const,
      compacted: true as const,
      result: {
        summary: "compacted",
        tokensBefore: 150_000,
        tokensAfter: 80_000,
        details: { readFiles: [], modifiedFiles: [], ...qualityFacts },
      },
    }));
    const promptCache = {
      retention: "short" as const,
      lastCallUsage: { input: 150_000, cacheRead: 32_000, total: 182_000 },
      observation: { broke: false, cacheRead: 32_000 },
      lastCacheTouchAt: 1_700_000_000_000,
    };
    const result = await recover(
      {
        runParams: {
          ...baseRunParams,
          onAgentEvent,
          trigger: "user",
          sandboxSessionKey: "global",
          sandboxAgentId: "main",
          modelSelectionLocked: true,
          modelFallbacksOverride: [],
        },
        contextEngine: makeContextEngine(compact),
        contextTokenBudget: 200_000,
        attempt: makeAttemptResult({ promptCache }),
        thinkLevel: "ultra",
        modelSelection: {
          provider: "openai",
          model: "gpt-5.5",
          authProfileId: "openai:work",
          authProfileIdSource: "user",
        },
      },
      { currentTokenCount: 277_403 },
    );

    expect(result.result).toMatchObject({ ok: true, compacted: true });
    expect(onAgentEvent.mock.lastCall?.[0].data).toEqual({
      phase: "end",
      itemId: "diag-1",
      completed: true,
      ...qualityFacts,
    });
    expect(compact).toHaveBeenCalledOnce();
    expect(compact.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "session-1",
      sessionKey: baseRunParams.sessionKey,
      currentTokenCount: 277_403,
      tokenBudget: 200_000,
      reason: "overflow",
      runtimeContext: {
        sandboxSessionKey: "global",
        sandboxAgentId: "main",
        trigger: "overflow",
        modelCallUrgency: "foreground",
        currentTokenCount: 277_403,
        provider: "openai",
        model: "gpt-5.5",
        modelSelectionLocked: true,
        modelFallbacksOverride: [],
        authProfileId: "openai:work",
        promptCache,
      },
    });
  });

  it("does not trust the active run fallback during recovery compaction", async () => {
    const compact = vi.fn(async (params: { runtimeContext?: ContextEngineRuntimeContext }) => {
      await params.runtimeContext?.llm?.complete({
        messages: [{ role: "user", content: "summarize" }],
      });
      return { ok: true as const, compacted: false as const };
    });
    const contextEngine = makeContextEngine(compact);
    const runParams = {
      ...baseRunParams,
      config: { agents: { defaults: { model: "openai/gpt-5.5" } } },
      sessionKey: "legacy-session",
      sessionFile: "legacy-session",
    } satisfies PreparedEmbeddedRunInput["runParams"];

    await expect(
      recover(
        {
          runParams,
          contextEngine,
          resolvedSessionKey: "legacy-session",
        },
        { diagId: "diag-unbound" },
      ),
    ).resolves.toMatchObject({
      result: {
        ok: false,
        compacted: false,
        reason: expect.stringContaining("not bound to an active session agent"),
      },
    });
    expect(completionMocks.acquireSimpleCompletionModelForAgent).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled", "failed-result"] as const)(
    "keeps committed context chronology when the backend is %s",
    async (outcome) => {
      const state = createEmbeddedRunContextRecoveryState();
      const requestBudget = {
        contextWindow: 32_768,
        reserveTokens: 8_192,
        fixedTokens: 4_000,
        pendingTokens: 100,
      };
      state.compactionRequestBudget = requestBudget;
      const controller = new AbortController();
      const error = new Error("backend settled after the committed replacement");
      const usageAccumulator = createUsageAccumulator();
      const compact = vi.fn<ContextEngine["compact"]>(async ({ runtimeContext }) => {
        const recorder = readCompactionAccountingRecorder(runtimeContext);
        expect(recorder?.requestBudget).toBe(requestBudget);
        expect(runtimeContext).not.toHaveProperty("requestBudget");
        recorder?.recordUsage?.({ input: 100, output: 50, total: 150 });
        recorder?.recordCompaction?.({
          tokensBefore: 120,
          tokensAfter: 40,
        });
        state.observeContextAccounting({ kind: "model", contextTokens: 20, successful: false });
        if (outcome === "failed") {
          throw error;
        }
        if (outcome === "cancelled") {
          controller.abort(error);
        }
        if (outcome === "failed-result") {
          return {
            ok: false,
            compacted: false,
            reason: error.message,
            result: {
              summary: "Unaccepted partial successor",
              tokensBefore: 100,
              tokensAfter: 70,
              sessionId: "unaccepted-successor",
            },
          };
        }
        return { ok: true, compacted: true, result: { tokensBefore: 100, tokensAfter: 70 } };
      });
      const input = makeRecoveryInput({
        state,
        usageAccumulator,
        runParams: { ...baseRunParams, abortSignal: controller.signal },
        contextEngine: makeContextEngine(compact, false),
      });
      const recovery = {
        ...recoveryRequest,
        tokenBudget: 100,
        diagId: "ordered-commit",
      };
      const pending = compactForRecovery(input, recovery);
      if (outcome === "cancelled") {
        await expect(pending).rejects.toBe(error);
      } else if (outcome === "failed-result") {
        const settled = await pending;
        const completedFact = { ok: false, compacted: true, reason: error.message };
        expect.soft(settled.result).toMatchObject(completedFact);
        expect.soft(settled.result.result).toBeUndefined();
        expect
          .soft(input.adoptCompactionTranscript)
          .toHaveBeenCalledExactlyOnceWith(completedFact, undefined);
      } else {
        await expect(pending).resolves.toMatchObject({ result: { ok: false } });
      }
      expect(compact).toHaveBeenCalledOnce();
      expect.soft(usageAccumulator).toMatchObject({ input: 100, output: 50, total: 150 });
      expect(state).toMatchObject({
        autoCompactionCount: 1,
        lastCompactionTokensAfter: 40,
        currentContextSnapshot: { tokens: 20 },
      });
    },
  );
});

describe("createEmbeddedRunCompactionRuntime", () => {
  beforeEach(() => setRuntimeConfigSnapshot({}));
  afterEach(() => clearRuntimeConfigSnapshot());

  async function createRuntime(
    sessionTarget?: ContextEngineSessionTarget,
    isTurnTainted?: () => boolean,
    storedHooks?: ReturnType<typeof createHookRunner>,
  ) {
    const hookRunner = {
      hasHooks: vi.fn(() => true),
      runBeforeCompaction: vi.fn(async () => undefined),
      runAfterCompaction: vi.fn(async () => undefined),
    };
    const onAgentEvent = vi.fn(async () => undefined);
    const currentTarget = {
      agentId: "main",
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      storePath: path.join(
        tempDirs.make("openclaw-overflow-compaction-session-"),
        "openclaw-agent.sqlite",
      ),
    };
    const admission = prepareSystemAgentRunAdmission(
      {},
      baseRunParams.runId,
      "main",
      "compaction-hook-test",
    );
    admissions.push(admission);
    const admittedRunContext = await admission.admit("embedded");
    const runParams = {
      ...baseRunParams,
      onAgentEvent,
      admittedRunContext,
      sessionTarget: storedHooks
        ? { ...currentTarget, expectedWriterRunId: baseRunParams.runId }
        : currentTarget,
      sessionManager: storedHooks ? undefined : SessionManager.inMemory(baseRunParams.workspaceDir),
    };
    const sessionPromptState = await createEmbeddedRunSessionPromptState({
      runParams,
      sessionAgentId: "main",
      resolvedSessionKey: baseRunParams.sessionKey,
      lifecycleGeneration: getAgentRunLifecycleGeneration(),
      onInterrupt: () => {},
    });
    const runtime = createEmbeddedRunCompactionRuntime({
      runParams,
      contextEngine: makeContextEngine(),
      hookRunner: storedHooks ?? (hookRunner as never),
      hookContext: {
        agentId: "main",
        sessionKey: "agent:main:session-1",
        sessionId: "session-1",
        workspaceDir: "/tmp/workspace",
      },
      sessionPromptState,
      isTurnTainted,
    });
    const compactResult = {
      ok: true,
      compacted: true,
      result: {
        summary: "compacted",
        tokensBefore: 120,
        tokensAfter: 50,
        sessionId: "rotated-session",
        sessionTarget,
      },
    };
    return { compactResult, hookRunner, onAgentEvent, runtime, sessionPromptState, currentTarget };
  }

  it("adopts a partial successor target and fires hooks against the rotated transcript", async () => {
    const { runtime, compactResult, sessionPromptState, currentTarget, hookRunner } =
      await createRuntime({
        sessionKey: "agent:main:session-1",
        threadId: "thread-hint",
      });

    await runtime.runOwnsCompactionBeforeHook("overflow recovery");
    const previousSessionId = await runtime.adoptCompactionTranscript(compactResult);

    expect(previousSessionId).toBe("session-1");
    expect(sessionPromptState.sessionTarget).toEqual({
      ...currentTarget,
      sessionId: "rotated-session",
      threadId: "thread-hint",
    });
    expect(sessionPromptState.sessionId).toBe("rotated-session");
    expect(sessionPromptState.committedCompactionSuccessor).toBeUndefined();
    await runtime.runOwnsCompactionAfterHook("overflow recovery", compactResult, previousSessionId);
    expect(hookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      { messageCount: -1, sessionFile: baseRunParams.sessionKey },
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenCount: 50,
        previousSessionId: "session-1",
        sessionFile: baseRunParams.sessionKey,
      }),
      expect.objectContaining({ sessionId: "rotated-session" }),
    );
  });

  it("offers stored history before context-engine compaction", async () => {
    const handler = vi.fn();
    const hooks = createHookRunner(
      createMockPluginRegistry([
        { hookName: "before_compaction", handler, conversationAccessAllowed: true },
      ]),
    );
    const { runtime } = await createRuntime(undefined, undefined, hooks);
    await runtime.runOwnsCompactionBeforeHook("overflow recovery");
    expect(handler).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ history: expect.objectContaining({ available: true }) }),
    );
  });

  it("reports the current turn taint on owned compaction hooks", async () => {
    let tainted = false;
    const { runtime, compactResult, hookRunner } = await createRuntime(undefined, () => tainted);

    await runtime.runOwnsCompactionBeforeHook("overflow recovery");
    tainted = true;
    await runtime.runOwnsCompactionAfterHook("overflow recovery", compactResult);

    expect(hookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ turnTainted: false }),
    );
    expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ turnTainted: true }),
    );
  });

  it("retires MCP predecessors when an in-memory compaction rotates identity", async () => {
    const fixture = await createRuntime();
    const { getOrCreateSessionMcpRuntime, getSessionMcpRuntimeTestManager, unopenedMcpConfig } =
      await import("../agent-bundle-mcp-manager.test-support.js");
    const { setSessionMcpRuntimeScheduler } = await import("../agent-bundle-mcp-manager-api.js");
    const scheduler = createTestGatewayScheduler();
    onTestFinished(() => scheduler.stop());
    await setSessionMcpRuntimeScheduler(scheduler);
    const manager = getSessionMcpRuntimeTestManager();
    const create = (sessionId: string) =>
      getOrCreateSessionMcpRuntime({
        sessionId,
        sessionKey: fixture.currentTarget.sessionKey,
        workspaceDir: path.dirname(fixture.currentTarget.storePath),
        cfg: unopenedMcpConfig,
        manifestRegistry: { plugins: [] },
      });
    try {
      await create(fixture.currentTarget.sessionId);
      const successor = await create("rotated-session");
      await fixture.runtime.adoptCompactionTranscript(fixture.compactResult);
      expect(manager.peekSession({ sessionId: fixture.currentTarget.sessionId })).toBeUndefined();
      expect(manager.peekSession({ sessionId: successor.sessionId })).toBe(successor);
    } finally {
      await manager.disposeAll();
    }
  });

  it("forwards non-empty compaction hook messages as agent events", async () => {
    const fixture = await createRuntime();

    fixture.runtime.onCompactionHookMessages({
      phase: "after",
      messages: ["", "Compaction complete"],
    });

    expect(fixture.onAgentEvent).toHaveBeenCalledWith({
      stream: "compaction",
      data: {
        phase: "notice",
        messages: ["Compaction complete"],
      },
      sessionKey: "agent:main:session-1",
    });
  });
});
