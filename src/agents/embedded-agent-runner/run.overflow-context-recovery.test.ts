import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { AssistantMessage } from "../../llm/types.js";
import { applyAgentCompactionSettingsFromConfig } from "../agent-settings.js";
import { clearBoundaryMaintenance, decideContextPressure } from "../context-pressure.js";
import { buildAssistantFailoverSignal } from "../embedded-agent-helpers/assistant-message-failures.js";
import { classifyFailoverSignal } from "../failover/classify.js";
import { agentSessionAutomaticCompaction } from "../sessions/agent-session-compaction.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { createCompactionRequestBudget } from "../sessions/compaction/request-budget.js";
import { createFreshLlmBoundaryTokenEstimator } from "../sessions/context-token-pressure.js";
import { SessionManager } from "../sessions/session-manager.js";
import { SettingsManager } from "../sessions/settings-manager.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import { createRecoveryDefaults } from "./run.recovery.test-support.js";
import { prepareEmbeddedAttemptPromptPreflight } from "./run/attempt-prompt-preflight.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import { createEmbeddedRunContextRecoveryState } from "./run/context-recovery-state.js";
import { recoverEmbeddedRunOverflow } from "./run/overflow-context-recovery.js";
import { CONTEXT_MAINTENANCE_SIGNAL_TEXT } from "./run/preemptive-compaction.js";
import { resolveEmbeddedRuntimeModelPolicy } from "./run/setup.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";
import {
  clearEmbeddedSessionPromptStates,
  retainEmbeddedSessionPromptState,
} from "./session-prompt-state.js";

const mocks = vi.hoisted(() => ({
  compact: vi.fn(),
  debug: vi.fn(),
  getProviderPromptState: vi.fn(),
  info: vi.fn(),
  isDebugEnabled: vi.fn(() => true),
  isNoRealConversationCompactionNoop: vi.fn(() => false),
  maintenance: vi.fn(),
  markProviderPromptRejected: vi.fn(),
  resetNoRealConversationTokenSnapshot: vi.fn(),
  sessionLikelyHasOversizedToolResults: vi.fn(() => false),
  truncateOversizedToolResults: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./context-engine-maintenance.js", () => ({
  runContextEngineMaintenance: mocks.maintenance,
}));

vi.mock("./logger.js", () => ({
  log: {
    debug: mocks.debug,
    info: mocks.info,
    isEnabled: mocks.isDebugEnabled,
    warn: mocks.warn,
  },
}));

vi.mock("./provider-prompt-state.js", () => ({
  getProviderPromptState: mocks.getProviderPromptState,
  markLastProviderPromptContextRejected: mocks.markProviderPromptRejected,
}));

vi.mock("./tool-result-truncation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tool-result-truncation.js")>()),
  resolveLiveToolResultMaxChars: () => 32_000,
  restoreCacheTtlToolResultProjections: vi.fn(),
  sessionLikelyHasOversizedToolResults: mocks.sessionLikelyHasOversizedToolResults,
  truncateOversizedToolResultsInSessionManager: mocks.truncateOversizedToolResults,
}));

vi.mock("./run/session-bootstrap.js", async () => {
  const { buildContextEngineCompactionSessionTarget } = await vi.importActual<
    typeof import("./run/session-bootstrap.js")
  >("./run/session-bootstrap.js");
  return {
    buildContextEngineCompactionSessionTarget,
    isNoRealConversationCompactionNoop: mocks.isNoRealConversationCompactionNoop,
    resetNoRealConversationTokenSnapshot: mocks.resetNoRealConversationTokenSnapshot,
  };
});

type RecoveryInput = Parameters<typeof recoverEmbeddedRunOverflow>[0];
type RecoveryInputOverrides = Omit<
  Partial<RecoveryInput>,
  "attempt" | "assistantOverflowCandidate"
> & {
  attempt?: Partial<EmbeddedRunAttemptResult>;
  assistantOverflowCandidate?: AssistantMessage;
};
type CompactionResult = Awaited<ReturnType<RecoveryInput["contextEngine"]["compact"]>>;

const overflowError = () => new Error("request_too_large: Request size exceeds context window");

const successfulCompaction = (): CompactionResult =>
  ({
    ok: true,
    compacted: true,
    result: {
      summary: "Compacted session",
      tokensBefore: 150_000,
      tokensAfter: 80_000,
    },
  }) as CompactionResult;

function makeAssistantMessage(
  input: Pick<AssistantMessage, "stopReason"> &
    Partial<Pick<AssistantMessage, "errorMessage" | "usage">>,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.6-luna",
    usage: input.usage ?? { ...createZeroUsageFixture(), input: 1, totalTokens: 1 },
    stopReason: input.stopReason,
    errorMessage: input.errorMessage,
    timestamp: 1,
  };
}

function makeInput(overrides: RecoveryInputOverrides = {}): RecoveryInput {
  const { assistantOverflowCandidate, ...restOverrides } = overrides;
  const promptError = Object.hasOwn(overrides, "promptError")
    ? overrides.promptError
    : overflowError();
  const attempt = makeAttemptResult({
    terminal: promptError
      ? { kind: "failed", source: "prompt", error: promptError }
      : { kind: "ok" },
    sessionIdUsed: "session-1",
    assistantTexts: [],
    messagesSnapshot: [],
    replayMetadata: { replaySafe: true, hadPotentialSideEffects: false },
    ...overrides.attempt,
  });

  const input: RecoveryInput = {
    ...createRecoveryDefaults(mocks.compact, () => input),
    // This leaf doubles orchestration; real admission and writer fencing have composed coverage.
    prepareRecoveryOwner: () => {
      const assertActive = composeSessionSourceAssertion([
        () => {
          input.runParams.abortSignal?.throwIfAborted();
          input.assertRecoveryActive();
        },
      ]);
      assertActive();
      const session = input.getActiveSession();
      return {
        session: {
          ...session,
          target: {
            ...session.target,
            agentId: session.target?.agentId ?? input.sessionAgentId,
            sessionId: session.id,
            sessionKey: session.target?.sessionKey ?? input.resolvedSessionKey,
            storePath:
              session.target?.storePath ?? path.join(input.workspaceDir, "openclaw-agent.sqlite"),
          },
        },
        assertActive,
        withTranscriptWrites: async <T>(signal: AbortSignal | undefined, run: () => Promise<T>) => {
          signal?.throwIfAborted();
          assertActive();
          return await run();
        },
      };
    },
    prepareRecoverySession: async () => ({
      sessionManager: SessionManager.inMemory("/tmp/workspace"),
      assertActive: composeSessionSourceAssertion([]),
      withSessionManagerRewriteLock: async <T>(operation: () => Promise<T> | T) =>
        await operation(),
    }),
    aborted: false,
    promptError,
    assistantOverflowCandidate: assistantOverflowCandidate
      ? {
          message: assistantOverflowCandidate,
          classification:
            assistantOverflowCandidate.stopReason === "error"
              ? classifyFailoverSignal(buildAssistantFailoverSignal(assistantOverflowCandidate), {
                  providerPlugin: null,
                })
              : null,
        }
      : undefined,
    attemptCompactionCount: 0,
    harnessRuntime: "embedded",
    prepareCurrentTranscriptRetry: vi.fn(),
    markOwnedTranscriptRetry: vi.fn(),
    retryTransientCompactionFailure: vi.fn(async () => false),
    ...restOverrides,
    attempt,
  };
  return input;
}

describe("recoverEmbeddedRunOverflow", () => {
  registerAgentSessionLoopTestLifecycle();
  afterEach(() => clearEmbeddedSessionPromptStates(["session-1", "rotated-session"]));
  beforeEach(() => {
    mocks.compact.mockReset().mockResolvedValue(successfulCompaction());
    mocks.debug.mockReset();
    mocks.getProviderPromptState.mockReset();
    mocks.info.mockReset();
    mocks.isDebugEnabled.mockReset().mockReturnValue(true);
    mocks.isNoRealConversationCompactionNoop.mockReset().mockReturnValue(false);
    mocks.maintenance.mockReset();
    mocks.markProviderPromptRejected.mockReset();
    mocks.resetNoRealConversationTokenSnapshot.mockReset();
    mocks.sessionLikelyHasOversizedToolResults.mockReset().mockReturnValue(false);
    mocks.truncateOversizedToolResults.mockReset().mockReturnValue({
      truncated: false,
      truncatedCount: 0,
      reason: "nothing to truncate",
    });
    mocks.warn.mockReset();
  });

  it("keeps no-limit overflow copy unchanged when only catalog capacity is known", async () => {
    const requestModel = {
      ...testModel,
      id: "catalog-only-capacity",
      provider: "catalog-only-provider",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:21166/v1",
      servingContextLimit: {
        id: "catalog-only-capacity",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:21166/v1",
        tokens: 16_384,
        observedAt: Date.now(),
      },
    };
    const input = makeInput({ requestModel, contextTokenBudget: 16_384 });
    input.state.overflowCompactionAttempts = 3;
    expect(await recoverEmbeddedRunOverflow(input)).toMatchObject({
      action: "surface",
      userText:
        "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
    });
  });

  it("recovers a nine-message chat using the server limit and keeps it for later same-route turns", async () => {
    const model = {
      ...testModel,
      provider: "overflow-proof",
      id: "small-server",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:21164/v1",
      contextWindow: 128_000,
    };
    const systemPrompt = "Required instructions. ".repeat(850);
    const manager = SessionManager.inMemory();
    for (let i = 0; i < 4; i++) {
      await manager.appendMessageAsync({
        role: "user",
        content: "Remember copper. " + "u".repeat(1200),
        timestamp: i,
      });
      await manager.appendMessageAsync(createAssistant(model, "a".repeat(1024)));
    }
    const pendingPrompt = "What is the code word? " + "p".repeat(1200);
    const pendingKey = "small-server-pending";
    const pendingUser = {
      role: "user" as const,
      content: pendingPrompt,
      timestamp: 9,
      idempotencyKey: pendingKey,
    };
    await manager.appendMessageAsync(pendingUser);
    const input = makeInput({
      contextTokenBudget: 128_000,
      requestModel: model,
      modelSelection: { provider: model.provider, model: model.id, authProfileIdSource: "auto" },
      promptError: null,
      assistantOverflowCandidate: makeAssistantMessage({
        stopReason: "error",
        errorMessage:
          "request (9842 tokens) exceeds the available context size (9259 tokens), try increasing it",
      }),
      attempt: { messagesSnapshot: manager.buildSessionContext().messages },
    });
    input.state.compactionRequestBudget = createCompactionRequestBudget({
      contextWindow: 128_000,
      reserveTokens: 20_000,
      systemPrompt,
      pendingPrompt,
      pendingUserIdempotencyKey: pendingKey,
    });
    let resumed: Awaited<ReturnType<typeof createTestSession>>["session"] | undefined;
    streamMocks.streamSimple.mockImplementation((activeModel) =>
      createAssistantResultStream(createAssistant(activeModel, "The code word is copper.")),
    );
    mocks.compact.mockImplementation(async ({ tokenBudget, runtimeContext }) => {
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
      applyAgentCompactionSettingsFromConfig({ settingsManager, contextTokenBudget: tokenBudget });
      const { session } = await createTestSession({
        model: { ...model, contextWindow: tokenBudget },
        sessionManager: manager,
        systemPrompt,
        settingsManager,
      });
      resumed = session;
      const outcome = await session[agentSessionAutomaticCompaction](
        undefined,
        "unresolved",
        undefined,
        readCompactionAccountingRecorder(runtimeContext),
      );
      if (outcome.status !== "completed") {
        return { ok: false, compacted: false, reason: outcome.reason };
      }
      return {
        ok: true,
        compacted: true,
        result: { ...outcome.result, tokensAfter: outcome.tokensAfter },
      };
    });
    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
    expect(mocks.compact).toHaveBeenCalledWith(
      expect.objectContaining({ tokenBudget: 9259, currentTokenCount: 9842 }),
    );
    expect(manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
    await resumed!.prompt(pendingPrompt, { persistedUserIdempotencyKey: pendingKey });
    expect(resumed!.getLastAssistantText()).toContain("copper");
    const laterPolicy = (runtimeModel = model) =>
      resolveEmbeddedRuntimeModelPolicy({
        cfg: {},
        provider: runtimeModel.provider,
        modelId: runtimeModel.id,
        nativeModelOwned: false,
        runtimeModel,
      });
    expect(laterPolicy().contextTokenBudget).toBe(9259);
    expect(laterPolicy({ ...model, baseUrl: model.baseUrl + "/other" }).contextTokenBudget).toBe(
      128_000,
    );
    expect(laterPolicy({ ...model, provider: "unrelated" }).contextTokenBudget).toBe(128_000);
    expect(laterPolicy({ ...model, api: "openai-responses" }).contextTokenBudget).toBe(128_000);
    expect(laterPolicy({ ...model, contextWindow: 8000 }).contextTokenBudget).toBe(8000);
    expect(model.contextWindow).toBe(128_000);
    // A retry can fail in preflight without repeating the server's original wording.
    mocks.compact.mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "Nothing to compact (session too small)",
    });
    const laterFailure = await recoverEmbeddedRunOverflow(
      makeInput({ requestModel: model, contextTokenBudget: 128_000 }),
    );
    expect(laterFailure).toMatchObject({
      action: "surface",
      userText: expect.stringContaining("9,259"),
    });
  });

  it.each([
    "Nothing to compact (session too small)",
    "No complete recent message fits beside the foreground prompt, tools, and summary. Reduce the request or select a larger context window.",
  ])("names the server limit and settings when recovery cannot fit: %s", async (reason) => {
    mocks.compact.mockResolvedValueOnce({ ok: false, compacted: false, reason });
    const input = makeInput({
      contextTokenBudget: 128_000,
      promptError: new Error(
        "request (9842 tokens) exceeds the available context size (9259 tokens), try increasing it",
      ),
    });
    const result = await recoverEmbeddedRunOverflow(input);
    expect(result).toMatchObject({ action: "surface", userText: expect.stringContaining("9,259") });
    expect(result).toMatchObject({
      action: "surface",
      userText: expect.stringContaining("models.providers.openai.models[].contextWindow"),
    });
    expect(result).toMatchObject({ userText: expect.stringContaining("contextTokens") });
  });

  it.each([
    [128_000, 9259],
    [8000, 8000],
  ])(
    "bounds tool-result truncation at the smaller of the budget %s and the server limit",
    async (budget, expected) => {
      const input = makeInput({
        contextTokenBudget: budget,
        promptError: new Error(
          "request (9842 tokens) exceeds the available context size (9259 tokens), try increasing it",
        ),
      });
      input.state.overflowCompactionAttempts = 3;
      mocks.sessionLikelyHasOversizedToolResults.mockReturnValue(true);
      mocks.truncateOversizedToolResults.mockResolvedValueOnce({
        truncated: true,
        truncatedCount: 1,
      });
      expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
      expect(mocks.sessionLikelyHasOversizedToolResults).toHaveBeenCalledWith(
        expect.objectContaining({ contextWindowTokens: expected }),
      );
      expect(mocks.truncateOversizedToolResults).toHaveBeenCalledWith(
        expect.objectContaining({ contextWindowTokens: expected }),
      );
    },
  );

  it.each([
    "400 Your input exceeds the context window of this model",
    '400 " Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input. Error Data: n/a, Additional Data: n/a"',
  ])("compacts and retries the classified assistant overflow: %s", async (errorMessage) => {
    const assistantOverflowCandidate = makeAssistantMessage({
      stopReason: "error",
      errorMessage,
    });
    const result = await recoverEmbeddedRunOverflow(
      makeInput({ promptError: null, assistantOverflowCandidate }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("source=assistantError"));
  });

  it.each([
    "400 Invalid 'reasoning_effort' value: 'off'. Supported values: none, minimal, low, medium, high, xhigh.",
    "400 Failed to apply prompt template. The model is loaded with context length of only 4096 tokens.",
  ])("does not compact an unrelated local-server rejection: %s", async (errorMessage) => {
    const input = makeInput({
      promptError: null,
      assistantOverflowCandidate: makeAssistantMessage({ stopReason: "error", errorMessage }),
      assistantErrorText: errorMessage,
    });

    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "none" });
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.markProviderPromptRejected).not.toHaveBeenCalled();
  });

  it("recovers a DashScope input-length range overflow as context overflow", async () => {
    const assistantOverflowCandidate = makeAssistantMessage({
      stopReason: "error",
      errorMessage:
        "400 <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 202745]",
    });
    // The provider body also carries these structured fields; the text wording
    // must outrank them so validation-shaped wrappers still recover.
    assistantOverflowCandidate.errorType = "invalid_request_error";
    assistantOverflowCandidate.errorCode = "invalid_parameter_error";
    const result = await recoverEmbeddedRunOverflow(
      makeInput({ promptError: null, assistantOverflowCandidate }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("source=assistantError"));
  });

  it("does not compact a validation rejection naming context_length_exceeded", async () => {
    const assistantOverflowCandidate = makeAssistantMessage({
      stopReason: "error",
      errorMessage: "500 Unsupported parameter: context_length_exceeded",
    });
    assistantOverflowCandidate.errorType = "invalid_request_error";
    assistantOverflowCandidate.errorCode = "unknown_parameter";
    const input = makeInput({
      promptError: null,
      assistantOverflowCandidate,
      assistantErrorText: assistantOverflowCandidate.errorMessage,
    });

    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "none" });
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.markProviderPromptRejected).not.toHaveBeenCalled();
    expect(mocks.truncateOversizedToolResults).not.toHaveBeenCalled();
  });

  it.each([{ name: "refusal alone", promptError: null, action: "none" }])(
    "preserves a structured refusal alongside $name",
    async ({ promptError, action }) => {
      const assistant = makeAssistantMessage({
        stopReason: "error",
        errorMessage: "Anthropic refusal: prompt is too long.",
      });
      assistant.diagnostics = [{ type: "provider_refusal", timestamp: 1 }];
      const input = makeInput({
        promptError,
        assistantOverflowCandidate: assistant,
        assistantErrorText: assistant.errorMessage,
      });

      expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action });
      expect(mocks.compact).toHaveBeenCalledTimes(action === "retry" ? 1 : 0);
      expect(mocks.truncateOversizedToolResults).not.toHaveBeenCalled();
    },
  );

  it("recovers a canonical zero-output length overflow", async () => {
    const assistantOverflowCandidate = makeAssistantMessage({
      stopReason: "length",
      usage: { ...createZeroUsageFixture(), input: 199_000, totalTokens: 199_000 },
    });
    const result = await recoverEmbeddedRunOverflow(
      makeInput({ promptError: null, assistantOverflowCandidate }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
  });

  it.each([
    {
      source: "precheck",
      reason: "Compaction timed out after 180000ms",
      summary: "Auto-compaction timed out before the next model request.",
    },
    {
      source: "precheck",
      reason: "The summary provider is unavailable",
      summary: "Auto-compaction failed before the next model request.",
    },
    {
      source: "prompt",
      reason: "Synthetic summary rejected",
      summary: "Auto-compaction failed after the provider rejected the prompt.",
    },
  ] as const)(
    "preserves a $source compaction failure: $reason",
    async ({ source, reason, summary }) => {
      mocks.compact.mockResolvedValueOnce({ ok: false, compacted: false, reason });
      const promptError = overflowError();
      const input = makeInput({
        promptError,
        attempt: {
          terminal: { kind: "failed", source, error: promptError },
          ...(source === "precheck"
            ? { preflightRecovery: { pressure: "overflow", route: "compact_only" } }
            : {}),
        },
      });

      const result = await recoverEmbeddedRunOverflow(input);

      expect(result).toMatchObject({
        action: "surface",
        kind: "compaction_failure",
        errorText: expect.stringContaining(reason),
        userText: expect.stringContaining(summary),
        ...(source === "prompt" ? { notice: summary + " Try again or run /compact." } : {}),
      });
      if (result.action !== "surface") {
        throw new Error("expected compaction failure");
      }
      expect(result.userText).toContain("Try again or run /compact");
      expect(result.userText).not.toContain("Context overflow");
      expect(mocks.markProviderPromptRejected).toHaveBeenCalledTimes(source === "prompt" ? 1 : 0);
      expect(input.prepareCurrentTranscriptRetry).not.toHaveBeenCalled();
    },
  );

  // Fault injection: soft-pressure maintenance must continue the turn whatever compaction does.
  it.each([
    {
      name: "summary provider unavailable",
      result: { ok: false, compacted: false, reason: "The summary provider is unavailable" },
    },
    { name: "guard blocked", result: { ok: false, compacted: false, reason: "guard_blocked" } },
    {
      name: "compaction timeout",
      result: { ok: false, compacted: false, reason: "Compaction timed out after 180000ms" },
    },
    {
      name: "removed nothing",
      result: {
        ok: true,
        compacted: true,
        result: { summary: "s", tokensBefore: 210_000, tokensAfter: 210_000 },
      },
    },
  ] as const)("continues the turn when boundary maintenance fails: $name", async ({ result }) => {
    mocks.compact.mockResolvedValueOnce(result as CompactionResult);
    const runId = `maintenance-${Math.random()}`;
    const promptError = new Error(CONTEXT_MAINTENANCE_SIGNAL_TEXT);
    const input = makeInput({
      promptError,
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: promptError },
        preflightRecovery: {
          route: "compact_only",
          pressure: "maintenance",
          source: "mid-turn",
          estimatedPromptTokens: 210_000,
          promptBudgetBeforeReserve: 204_000,
          overflowTokens: 6_000,
        },
      },
    });
    input.runParams = { ...input.runParams, runId };
    try {
      expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
      expect(mocks.compact).toHaveBeenCalledOnce();
      expect(input.prepareCurrentTranscriptRetry).toHaveBeenCalled();
      // Maintenance that cannot reduce context is not retried at every later request.
      expect(
        decideContextPressure({
          estimatedPromptTokens: 210_000,
          windowTokens: 272_000,
          maintenanceDue: true,
          boundarySafe: true,
          runId,
        }),
      ).toBeUndefined();
    } finally {
      clearBoundaryMaintenance(runId);
    }
  });

  it("keeps the overflow failure when the request cannot fit and compaction fails", async () => {
    mocks.compact.mockResolvedValueOnce({ ok: false, compacted: false, reason: "guard_blocked" });
    const promptError = overflowError();
    const input = makeInput({
      promptError,
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: promptError },
        preflightRecovery: { route: "compact_only", pressure: "overflow", source: "mid-turn" },
      },
    });
    expect(await recoverEmbeddedRunOverflow(input)).toMatchObject({
      action: "surface",
      kind: "compaction_failure",
    });
  });

  it("keeps provider overflow guidance when compaction only skipped", async () => {
    mocks.compact.mockResolvedValueOnce({
      ok: true,
      compacted: false,
      reason: "nothing to compact",
    });

    const result = await recoverEmbeddedRunOverflow(makeInput({ promptError: overflowError() }));

    expect(result).toMatchObject({
      action: "surface",
      kind: "context_overflow",
      userText: expect.stringContaining("Context overflow"),
    });
  });

  it("waits out a provider outage during compaction and compacts again", async () => {
    const rawError =
      '502: {"error_name":"origin_bad_gateway","retry_after":60,"retryable":true,"status":502}';
    mocks.compact
      .mockResolvedValueOnce({
        ok: false,
        compacted: false,
        reason: `Compaction safeguard: summarization failed: All models failed (1): ${rawError}`,
        failure: { reason: "overloaded", status: 502, code: "502", rawError },
      })
      .mockResolvedValueOnce(successfulCompaction());
    const state = createEmbeddedRunContextRecoveryState();
    const retryTransientCompactionFailure = vi.fn(async () => true);
    const precheckAttempt = {
      terminal: { kind: "failed", source: "precheck", error: overflowError() },
      sessionIdUsed: "session-1",
      messagesSnapshot: [],
      preflightRecovery: { pressure: "overflow", route: "compact_only", source: "mid-turn" },
    } satisfies Partial<EmbeddedRunAttemptResult>;
    const input = makeInput({ state, retryTransientCompactionFailure, attempt: precheckAttempt });

    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
    expect(retryTransientCompactionFailure).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "overloaded", code: "502", message: rawError }),
    );
    expect(input.prepareCurrentTranscriptRetry).toHaveBeenCalledOnce();
    expect(state.overflowCompactionAttempts).toBe(0);

    // The retried attempt hits the same budget check and compacts.
    const retried = makeInput({ state, retryTransientCompactionFailure, attempt: precheckAttempt });
    expect(await recoverEmbeddedRunOverflow(retried)).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledTimes(2);
    expect(retryTransientCompactionFailure).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "the retry policy declines",
      failure: { reason: "rate_limit", status: 429 },
      reason: "Summarization failed: 429 rate limited",
      consulted: true,
      copy: "Auto-compaction could not reach the model provider before the next model request",
    },
    {
      name: "the failure is not transient",
      failure: { reason: "auth", status: 401 },
      reason: "Summarization failed: 401 invalid key",
      consulted: false,
      copy: "Auto-compaction failed before the next model request",
    },
    {
      name: "the compaction watchdog timed out",
      failure: { reason: "timeout" },
      reason: "Compaction timed out",
      consulted: false,
      copy: "Auto-compaction timed out before the next model request",
    },
  ])("surfaces the compaction failure when $name", async ({ failure, reason, consulted, copy }) => {
    mocks.compact.mockResolvedValueOnce({ ok: false, compacted: false, reason, failure });
    const retryTransientCompactionFailure = vi.fn(async () => false);
    const input = makeInput({
      retryTransientCompactionFailure,
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: overflowError() },
        sessionIdUsed: "session-1",
        messagesSnapshot: [],
      },
    });

    expect(await recoverEmbeddedRunOverflow(input)).toMatchObject({
      action: "surface",
      kind: "compaction_failure",
      userText: `${copy}. Try again or run /compact.`,
    });
    expect(retryTransientCompactionFailure).toHaveBeenCalledTimes(consulted ? 1 : 0);
    expect(input.state.overflowCompactionAttempts).toBe(1);
  });

  it("truncates the active successor projection after mixed preflight compaction", async () => {
    let sessionId = "session-1";
    using predecessor = retainEmbeddedSessionPromptState(sessionId);
    using successor = retainEmbeddedSessionPromptState("rotated-session");
    predecessor.state.toolResults.frozen.add("predecessor-only");
    const successorProjection = successor.state.toolResults;
    successorProjection.frozen.add("successor-only");
    mocks.truncateOversizedToolResults.mockReturnValueOnce({
      truncated: true,
      truncatedCount: 2,
    });
    const input = makeInput({
      getActiveSession: () => ({ id: sessionId, file: `/tmp/${sessionId}.jsonl` }),
      adoptCompactionTranscript: vi.fn(async () => {
        sessionId = "rotated-session";
        return "session-1";
      }),
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: overflowError() },
        sessionIdUsed: "session-1",
        messagesSnapshot: [],
        preflightRecovery: { pressure: "overflow", route: "compact_then_truncate" },
      },
    });

    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
    expect(mocks.truncateOversizedToolResults).toHaveBeenCalledWith(
      expect.objectContaining({
        projectionState: successorProjection,
        preserveSentToolResults: true,
      }),
    );
    expect(input.prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
  });

  it.each([
    { successful: false, tokensAfter: 80_000 },
    { successful: true, tokensAfter: 150_000 },
  ])("bounds recovery until completed progress ($successful, $tokensAfter)", async (testCase) => {
    mocks.compact.mockResolvedValue({
      ok: true,
      compacted: true,
      result: {
        summary: "Committed summary",
        tokensBefore: 150_000,
        tokensAfter: testCase.tokensAfter,
      },
    });
    const state = createEmbeddedRunContextRecoveryState();
    let committedCompactions = 0;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const input = makeInput({ state });
      input.runParams.onAutoCompactionSucceeded = () => committedCompactions++;
      const result = await recoverEmbeddedRunOverflow(input);
      expect(result).toMatchObject(
        attempt < 3 || testCase.successful
          ? { action: "retry" }
          : { action: "surface", kind: "context_overflow" },
      );
      state.observeContextAccounting({
        kind: "model",
        contextTokens: 20,
        successful: testCase.successful,
      });
    }
    expect(committedCompactions).toBe(testCase.successful ? 4 : 3);
  });

  it("bypasses compaction for a compaction_failure overflow", async () => {
    const promptError = new Error(
      "request_too_large: summarization failed - Request size exceeds model context window",
    );

    const result = await recoverEmbeddedRunOverflow(makeInput({ promptError }));

    expect(result).toMatchObject({ action: "surface", kind: "compaction_failure" });
    expect(mocks.compact).not.toHaveBeenCalled();
  });

  it("stops the run on a provider request-size ceiling instead of compacting", async () => {
    // Groq refuses an oversized single request with a 413 naming TPM that states both numbers.
    // Requested above Limit cannot be admitted by any bucket state, and compaction budgets
    // against the model's context window rather than this per-request ceiling, so the owner
    // must stop the run rather than compact, adopt a transcript, truncate, or retry.
    const promptError = new Error(
      "413 Request too large for model `openai/gpt-oss-120b` in organization `org_x` " +
        "service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 8098, " +
        "please reduce your message size and try again.",
    );

    // Oversized tool results are present, so a bypass that only skipped compaction would still
    // fall into fallback truncation and return { action: "retry" }. This pins real terminality.
    mocks.sessionLikelyHasOversizedToolResults.mockReturnValue(true);
    const input = makeInput({ promptError });

    const result = await recoverEmbeddedRunOverflow(input);

    // Returning { action: "none" } would hand the refusal back to the same-model rate-limit
    // retry that reported it, so the run must end here rather than merely skip compaction.
    expect(result).toMatchObject({
      action: "surface",
      kind: "context_overflow",
      userText:
        "This request needs 8,098 tokens. Your limit is 8,000. Try another model or provider.",
      notice:
        "This request needs 8,098 tokens. Your limit is 8,000. Try another model or provider.",
    });
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.truncateOversizedToolResults).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining("provider request-size ceiling"),
    );
    // The run's recovery budget is untouched, so a genuine overflow later in the same run still
    // gets its full compaction attempts and its one tool-result truncation.
    expect(input.state.overflowCompactionAttempts).toBe(0);
    expect(input.state.toolResultTruncationAttempted).toBe(false);
  });

  it("attributes oversized fixed context without retrying compaction or suggesting reset", async () => {
    const input = makeInput({ contextTokenBudget: 32_000 });
    input.state.compactionRequestBudget = createCompactionRequestBudget({
      contextWindow: 32_000,
      reserveTokens: 4_000,
      systemPrompt: "Plugin instructions. ".repeat(10_000),
      pendingPrompt: "hello",
    });
    const result = await recoverEmbeddedRunOverflow(input);
    expect(result).toMatchObject({
      action: "surface",
      kind: "context_overflow",
      userText: expect.stringContaining("system prompt, injected context, or tool definitions"),
    });
    expect(result).toMatchObject({
      userText: expect.stringContaining("Reduce plugin-provided system context"),
    });
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.truncateOversizedToolResults).not.toHaveBeenCalled();
  });

  it("reports a compaction that cannot keep any recent message as an unshrinkable request", async () => {
    const reason =
      "No complete recent message fits beside the foreground prompt, tools, and summary. Reduce the request or select a larger context window.";
    mocks.compact.mockResolvedValueOnce({ ok: false, compacted: false, reason });
    const input = makeInput({
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: overflowError() },
        sessionIdUsed: "session-1",
        messagesSnapshot: [],
      },
    });
    const result = await recoverEmbeddedRunOverflow(input);
    expect(result).toMatchObject({
      action: "surface",
      kind: "compaction_failure",
      userText: reason,
    });
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining("suggestedAction=reduce_context"),
    );
  });

  it("rejects oversized pending input once and answers after its persisted history is compacted", async () => {
    const contextWindow = 40_000;
    const systemPrompt = "Follow the project rules. ".repeat(2_000);
    const oversized = "Oversized source material. ".repeat(8_000);
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "Remember copper.", timestamp: 1 });
    manager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ACK" }]));
    manager.appendMessage({ role: "user", content: oversized, timestamp: 3 });
    const before = structuredClone(manager.getBranch());
    const requestBudget = createCompactionRequestBudget({
      contextWindow,
      reserveTokens: 10_000,
      systemPrompt,
      pendingPrompt: oversized,
    });
    const preflight = await prepareEmbeddedAttemptPromptPreflight({
      attempt: {
        provider: testModel.provider,
        modelId: testModel.id,
        model: testModel,
        sessionId: "session-1",
        sessionFile: "unused",
      },
      compactionReplayEnabled: false,
      contextEnginePromptAuthority: "assembled",
      contextTokenBudget: contextWindow,
      hookMessagesForCurrentPrompt: manager.buildSessionContext().messages,
      includeBoundaryTimestamp: false,
      promptForPrecheck: oversized,
      pendingInputTokens: requestBudget.pendingTokens,
      reserveTokens: 10_000,
      sessionMessageCount: 3,
      systemPrompt,
      toolResultMaxChars: 32_000,
      state: {
        contextBudgetStatus: undefined,
        preflightRecovery: undefined,
        promptError: null,
        promptErrorSource: null,
        skipPromptSubmission: false,
      },
    });
    expect(preflight.skipPromptSubmission).toBe(true);
    const input = makeInput({
      contextTokenBudget: contextWindow,
      promptError: preflight.promptError,
      attempt: {
        terminal: { kind: "failed", source: "precheck", error: preflight.promptError },
        preflightRecovery: preflight.preflightRecovery,
      },
    });
    input.state.compactionRequestBudget = requestBudget;
    expect(await recoverEmbeddedRunOverflow(input)).toMatchObject({
      action: "surface",
      kind: "context_overflow",
      userText: expect.stringContaining("Send a smaller message"),
    });
    expect(mocks.compact).not.toHaveBeenCalled();
    expect(mocks.truncateOversizedToolResults).not.toHaveBeenCalled();
    expect(input.state.overflowCompactionAttempts).toBe(0);
    expect(manager.getBranch()).toEqual(before);

    const pendingPrompt = "What is the code word?";
    const pendingUserIdempotencyKey = "normal-follow-up";
    const pendingUser = {
      role: "user" as const,
      content: pendingPrompt,
      timestamp: 4,
      idempotencyKey: pendingUserIdempotencyKey,
    };
    manager.appendMessage(pendingUser);
    const { session } = await createTestSession({
      model: { ...testModel, contextWindow },
      sessionManager: manager,
      systemPrompt,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false, keepRecentTokens: 20_000, reserveTokens: 10_000 },
        retry: { enabled: false },
      }),
    });
    streamMocks.streamSimple.mockImplementation((model, context) => {
      const text = session.isCompacting ? "The code word is copper." : "copper";
      if (!session.isCompacting) {
        expect(JSON.stringify(context.messages)).not.toContain(oversized);
        expect(JSON.stringify(context.messages)).toContain("copper");
        // Prepared system-prompt copies are a derived cache, not additional provider input.
        const estimateTokens = createFreshLlmBoundaryTokenEstimator(context);
        expect(estimateTokens({ messages: context.messages, prompt: "" })).toBeLessThan(
          contextWindow - 10_000,
        );
      }
      return createAssistantResultStream(createAssistant(model, [{ type: "text", text }]));
    });
    mocks.compact.mockImplementation(async ({ runtimeContext }) => {
      const outcome = await session[agentSessionAutomaticCompaction](
        undefined,
        "unresolved",
        undefined,
        readCompactionAccountingRecorder(runtimeContext),
      );
      if (outcome.status !== "completed") {
        throw new Error(outcome.reason);
      }
      return {
        ok: true,
        compacted: true,
        result: { ...outcome.result, tokensAfter: outcome.tokensAfter },
      };
    });
    input.state.compactionRequestBudget = createCompactionRequestBudget({
      contextWindow,
      reserveTokens: 10_000,
      systemPrompt,
      pendingPrompt,
      pendingUserIdempotencyKey,
    });
    expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
    await session.prompt(pendingPrompt, { persistedUserIdempotencyKey: pendingUserIdempotencyKey });
    expect(session.getLastAssistantText()).toBe("copper");
    expect(manager.getEntry(before.at(-1)!.id)).toMatchObject({ message: { content: oversized } });
  });

  it("recovers overflow reported only by the assistant error text", async () => {
    const result = await recoverEmbeddedRunOverflow(
      makeInput({
        promptError: null,
        assistantErrorText: "request_too_large: Request size exceeds model context window",
      }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("source=assistantError"));
  });

  it("does not inherit stale assistant overflow after a non-overflow prompt error", async () => {
    const result = await recoverEmbeddedRunOverflow(
      makeInput({
        promptError: new Error("transport disconnected"),
        assistantErrorText: "request_too_large: Request size exceeds model context window",
      }),
    );

    expect(result).toEqual({ action: "none" });
    expect(mocks.compact).not.toHaveBeenCalled();
  });

  it.each(["mid-turn"] as const)(
    "compacts predicted prompt pressure as a budget request with source=%s",
    async (source) => {
      const promptError = overflowError();
      const input = makeInput({
        promptError,
        attempt: {
          terminal: { kind: "failed", source: "precheck", error: promptError },
          preflightRecovery: {
            pressure: "overflow",
            route: "compact_then_truncate",
            source,
            estimatedPromptTokens: 268_138,
            promptBudgetBeforeReserve: 241_616,
            overflowTokens: 26_522,
          },
        },
      });
      const result = await recoverEmbeddedRunOverflow(input);

      expect(result).toEqual({ action: "retry" });
      expect(mocks.compact).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenBudget: 241_616,
          currentTokenCount: 268_138,
          runtimeContext: expect.objectContaining({ trigger: "budget" }),
          runtimeSettings: expect.objectContaining({
            diagnostics: expect.objectContaining({ degradedReason: null }),
          }),
        }),
      );
      expect(input.prepareCurrentTranscriptRetry).toHaveBeenCalledOnce();
      expect(input.prepareCompactedTranscriptRetry).not.toHaveBeenCalled();
      expect(mocks.markProviderPromptRejected).not.toHaveBeenCalled();
      expect(input.runOwnsCompactionBeforeHook).toHaveBeenCalledWith("context budget recovery");
      expect(input.runOwnsCompactionAfterHook).toHaveBeenCalledWith(
        "context budget recovery",
        expect.objectContaining({ compacted: true, ok: true }),
        undefined,
      );
      expect(
        readCompactionAccountingRecorder(mocks.compact.mock.calls[0]?.[0]?.runtimeContext),
      ).toMatchObject({ pendingRequestState: "unresolved" });
    },
  );

  it("keeps the raw budget for provider overflow with preflight metadata", async () => {
    const result = await recoverEmbeddedRunOverflow(
      makeInput({
        promptError: new Error("Context window exceeded: requested 12,000 tokens"),
        attempt: {
          preflightRecovery: {
            pressure: "overflow",
            route: "compact_then_truncate",
            source: "mid-turn",
            estimatedPromptTokens: 268_138,
            promptBudgetBeforeReserve: 241_616,
            overflowTokens: 26_522,
          },
        },
      }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(mocks.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenBudget: 200_000,
        currentTokenCount: 12_000,
        runtimeContext: expect.objectContaining({ trigger: "overflow" }),
      }),
    );
  });

  it("does not reset the overflow-compaction budget after an in-attempt compaction", async () => {
    const state = createEmbeddedRunContextRecoveryState();
    const input = makeInput({ state, attemptCompactionCount: 1 });
    const result = await recoverEmbeddedRunOverflow(input);

    expect(result).toEqual({ action: "retry" });
    expect(state.overflowCompactionAttempts).toBe(1);
    expect(input.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
    expect(mocks.compact).not.toHaveBeenCalled();
  });

  it("resets stale token state after an empty preflight compaction", async () => {
    const state = createEmbeddedRunContextRecoveryState();
    state.lastCompactionTokensAfter = 80_000;
    state.lastContextBudgetStatus = {
      schemaVersion: 1,
      source: "pre-prompt-estimate",
      updatedAt: 1,
      provider: "openai",
      model: "gpt-test",
      route: "compact_only",
      shouldCompact: true,
      estimatedPromptTokens: 268_138,
      contextTokenBudget: 200_000,
      promptBudgetBeforeReserve: 196_000,
      reserveTokens: 4_000,
      effectiveReserveTokens: 4_000,
      remainingPromptBudgetTokens: 0,
      overflowTokens: 72_138,
      toolResultReducibleChars: 0,
      messageCount: 0,
      unwindowedMessageCount: 0,
    };
    mocks.compact.mockResolvedValueOnce({
      ok: true,
      compacted: false,
      reason: "no real conversation messages",
    });
    mocks.isNoRealConversationCompactionNoop.mockReturnValueOnce(true);

    const result = await recoverEmbeddedRunOverflow(
      makeInput({
        state,
        attempt: { preflightRecovery: { pressure: "overflow", route: "compact_only" } },
      }),
    );

    expect(result).toEqual({ action: "retry" });
    expect(state.lastCompactionTokensAfter).toBeUndefined();
    expect(state.lastContextBudgetStatus).toBeUndefined();
    expect(mocks.resetNoRealConversationTokenSnapshot).toHaveBeenCalledWith({
      sessionTarget: undefined,
      sessionPersistence: undefined,
      assertActive: expect.any(Function),
    });
  });

  describe("earlier-history rejection", () => {
    const rejection = (rejectedEarlierItem?: string): AssistantMessage => ({
      ...makeAssistantMessage({
        stopReason: "error",
        errorMessage:
          "400 messages.1.content.0.tool_result: all content must be type `text` if `is_error` is true",
      }),
      ...(rejectedEarlierItem ? { rejectedEarlierItem } : {}),
    });

    it("compacts once, tells the person, and retries; a second rejection stays terminal", async () => {
      const input = makeInput({
        promptError: null,
        assistantOverflowCandidate: rejection("messages.1"),
      });
      const first = await recoverEmbeddedRunOverflow(input);
      const second = await recoverEmbeddedRunOverflow(input);

      expect([first, second]).toEqual([{ action: "retry" }, { action: "none" }]);
      expect(mocks.compact).toHaveBeenCalledOnce();
      // The same preparation `/compact` uses: no pending-request hold, so its minimum tail applies.
      expect(
        readCompactionAccountingRecorder(mocks.compact.mock.calls[0]?.[0]?.runtimeContext),
      ).toMatchObject({ manualPreparation: true, pendingRequestState: undefined });
      expect(input.onCompactionHookMessages).toHaveBeenCalledExactlyOnceWith({
        phase: "after",
        messages: [expect.stringContaining("including the recent turns")],
      });
      expect(input.prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
      expect(mocks.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^\[rejected-history-recovery\] .* earlier item messages\.1;.*error=400 messages\.1/u,
        ),
      );
    });

    it("does not compact a rejection the transport did not attribute to earlier history", async () => {
      const input = makeInput({ promptError: null, assistantOverflowCandidate: rejection() });
      expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "none" });
      expect(mocks.compact).not.toHaveBeenCalled();
    });

    it("stays terminal when compaction cannot remove anything", async () => {
      mocks.compact.mockResolvedValueOnce({
        ok: true,
        compacted: false,
        reason: "Nothing to compact (session too small)",
      });
      const input = makeInput({
        promptError: null,
        assistantOverflowCandidate: rejection("messages.1"),
      });
      expect(await recoverEmbeddedRunOverflow(input)).toEqual({ action: "none" });
      expect(input.onCompactionHookMessages).not.toHaveBeenCalled();
    });
  });
});
