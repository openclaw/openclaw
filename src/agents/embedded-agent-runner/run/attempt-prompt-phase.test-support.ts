import { vi } from "vitest";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import type { SubsystemLogger } from "../../../logging/subsystem.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import type { AgentMessage } from "../../runtime/index.js";
import { createFixedRequestTokenEstimator } from "../../sessions/context-token-pressure.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import type { prepareEmbeddedAttemptPromptAssembly } from "./attempt-prompt-build.js";
import type {
  runEmbeddedAttemptPromptPhase,
  EmbeddedAttemptPromptState,
} from "./attempt-prompt-phase.js";
import type { prepareEmbeddedAttemptPromptPreflight } from "./attempt-prompt-preflight.js";
import type { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import type { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";

const mocks = vi.hoisted(() => ({
  applyPromptToolsAllow: vi.fn(),
  beforeAgentRun: vi.fn(),
  handlePromptError: vi.fn(),
  observePrompt: vi.fn(),
  prepareGooglePromptCache: vi.fn(),
  preparePromptAssembly: vi.fn<typeof prepareEmbeddedAttemptPromptAssembly>(),
  preparePromptContext: vi.fn(),
  preparePromptExecution: vi.fn(),
  preparePromptPreflight: vi.fn(),
  removeTrailingCompactedMessage: vi.fn(),
  resolveApiKey: vi.fn(),
  submitPrompt: vi.fn(),
  isEnabled: vi.fn<SubsystemLogger["isEnabled"]>(),
  debug: vi.fn<SubsystemLogger["debug"]>(),
  warn: vi.fn(),
}));

vi.mock("../google-prompt-cache.js", () => ({
  prepareGooglePromptCacheStreamFn: mocks.prepareGooglePromptCache,
}));
vi.mock("../logger.js", () => ({
  log: { debug: mocks.debug, warn: mocks.warn, isEnabled: mocks.isEnabled },
}));
vi.mock("../stream-resolution.js", () => ({
  resolveEmbeddedAgentApiKey() {
    return mocks.resolveApiKey();
  },
}));
vi.mock("./attempt-prompt-build.js", () => ({
  prepareEmbeddedAttemptPromptAssembly: mocks.preparePromptAssembly,
  prepareEmbeddedAttemptPromptContext: mocks.preparePromptContext,
}));
vi.mock("./attempt-prompt-submit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attempt-prompt-submit.js")>()),
  handleEmbeddedAttemptPromptError: mocks.handlePromptError,
  submitEmbeddedAttemptPrompt: mocks.submitPrompt,
}));
vi.mock("./prompt-image-preparation.js", () => ({
  prepareEmbeddedAttemptPromptExecution: mocks.preparePromptExecution,
}));
vi.mock("./attempt-prompt-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attempt-prompt-preflight.js")>()),
  prepareEmbeddedAttemptPromptPreflight: mocks.preparePromptPreflight,
}));
vi.mock("./attempt-prompt-support.js", () => ({
  applyPromptBuildToolsAllow: mocks.applyPromptToolsAllow,
  observeEmbeddedAttemptPrompt: mocks.observePrompt,
}));
vi.mock("./attempt-transcript-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attempt-transcript-helpers.js")>()),
  removeTrailingRequestBoundaryCompactedMessage: mocks.removeTrailingCompactedMessage,
}));

export { mocks };

type PromptPhaseInput = Parameters<typeof runEmbeddedAttemptPromptPhase>[0];
type AssemblyCall = Parameters<typeof prepareEmbeddedAttemptPromptAssembly>[0];
type FixturePromptToolPolicy = ReturnType<
  typeof createPromptBuildToolPolicy<{ name: string }, { name: string }, { name: string }>
>;
export type PromptPreflightCall = Parameters<typeof prepareEmbeddedAttemptPromptPreflight>[0];
export type PromptSubmissionCall = Parameters<typeof submitEmbeddedAttemptPrompt>[0];

export function createPromptAssemblyResult(
  input: AssemblyCall,
): Awaited<ReturnType<typeof prepareEmbeddedAttemptPromptAssembly>> {
  return {
    assertHostActive: undefined,
    hookCtx: {
      ...buildEmbeddedAgentHookContext(input.attempt, input.hookAgentId, input.diagnosticTrace),
      activeProjectKeys: [...(input.attempt.preparedModelRuntime?.activeProjectKeys ?? [])],
      modelProviderId: input.attempt.model.provider,
      modelId: input.attempt.model.id,
      contextTokenBudget: input.attempt.contextTokenBudget ?? input.attempt.model.contextWindow,
      inputProvenance: input.attempt.inputProvenance,
    },
    effectivePrompt: input.attempt.prompt,
    effectiveTranscriptPrompt: input.attempt.prompt,
    promptBuildPrependContext: undefined,
    promptBuildAppendContext: undefined,
    originContext: undefined,
    transcriptLeafId: null,
  };
}

export function createFixture({ pendingPrompt = "hello", pendingImageCount = 1 } = {}) {
  mocks.isEnabled.mockReturnValue(false);
  const order: string[] = [];
  const promptState: EmbeddedAttemptPromptState = {
    contextBudgetStatus: undefined,
    yieldAborted: false,
  };
  const executionState: PromptPhaseInput["state"] = {
    beforeAgentRunBlockedBy: undefined,
    terminal: { kind: "ok" },
    trajectoryEndRecorded: false,
  };
  const yieldState = {
    yieldAbortSettled: null as Promise<void> | null,
    yieldDetected: false,
    yieldMessage: null as string | null,
  };
  const messages: AgentMessage[] = [];
  const activeSession = {
    isCompacting: false,
    get messages(): AgentMessage[] {
      return this.agent.state.messages;
    },
    agent: {
      state: { messages },
      streamFn: vi.fn(),
    },
  };
  const sessionManager = {
    getSessionTarget: () => undefined,
    getHeader: () => ({ version: 3 }),
    appendCustomEntryAsync: vi.fn(async () => undefined),
    getEntries: vi.fn(() => []),
  };
  const sessionRuntimeState = { systemPromptText: "system", prePromptMessageCount: 1 };
  const stopAcceptingSteerMessages = vi.fn(() => {
    order.push("stop-steering");
  });

  mocks.preparePromptAssembly.mockImplementation(async (input: AssemblyCall) => {
    order.push("assembly");
    input.applyPromptBuildToolsAllow(undefined);
    return {
      ...createPromptAssemblyResult(input),
      effectivePrompt: pendingPrompt,
      effectiveTranscriptPrompt: pendingPrompt,
      transcriptLeafId: "leaf-1",
    };
  });
  mocks.preparePromptContext.mockImplementation(() => {
    order.push("context");
    return {
      aggregatePressureEngaged: false,
      contextTokenBudget: 32_000,
      currentUserTimestampOverride: { timestamp: 123, text: "hello" },
      effectivePrompt: "hello",
      hookMessagesForCurrentPrompt: [],
      llmBoundaryPromptForPrecheck: pendingPrompt,
      prePromptMessageCount: 2,
      promptForModel: "hello",
      promptForSession: "hello",
      promptSubmission: { prompt: "hello", runtimeOnly: false },
      promptToolResultAggregateMaxChars: 2_000,
      promptToolResultMaxChars: 1_000,
      runtimeContextMessageForCurrentTurn: { role: "custom", content: "runtime" },
      systemPromptForHook: "system",
    };
  });
  mocks.beforeAgentRun.mockImplementation(async () => {
    order.push("before-agent-run");
    return { outcome: "pass" as const };
  });
  mocks.resolveApiKey.mockResolvedValue("test-key");
  mocks.prepareGooglePromptCache.mockImplementation(async () => {
    order.push("google-cache");
    return undefined;
  });
  mocks.preparePromptExecution.mockImplementation(async () => {
    order.push("images");
    return {
      images: Array.from({ length: pendingImageCount }, () => ({
        type: "image",
        data: "aW1hZ2U=",
        mimeType: "image/png",
      })),
      imageFactIndexes: [null],
      detectedRefs: [],
      failedMediaCount: 0,
      loadedCount: 1,
      skippedCount: 0,
    };
  });
  mocks.observePrompt.mockImplementation((input: { skipPromptSubmission: boolean }) => {
    order.push("observe");
    return { skipPromptSubmission: input.skipPromptSubmission };
  });
  mocks.preparePromptPreflight.mockImplementation(async (preflightInput: PromptPreflightCall) => {
    order.push("preflight");
    return preflightInput.state;
  });
  mocks.submitPrompt.mockImplementation(async (submissionInput: PromptSubmissionCall) => {
    order.push("submit");
    submissionInput.onFinalPromptText("hello");
  });
  mocks.handlePromptError.mockResolvedValue({});
  const input = {
    attempt: {
      model: { id: "model-1", provider: "test" },
      modelId: "model-1",
      provider: "test",
      runId: "run-1",
      sessionId: "session-1",
    },
    isRawModelRun: false,
    runAbortController: new AbortController(),
    state: executionState,
    sessionLock: {
      withOwnedTranscriptWrite: async <T>(operation: () => Promise<T> | T) => await operation(),
    },
    setup: {
      prepStages: { mark: vi.fn() },
      effectiveFsWorkspaceOnly: false,
      effectiveWorkspace: "/tmp/workspace",
      sandbox: null,
      sessionAgentId: "main",
    },
    diagnostics: { diagnosticTrace: {}, runTrace: {} },
    prepared: {
      bootstrap: createEmptyPromptBootstrap(),
      bundleTools: {},
      sessionRuntime: {
        agentSession: {
          activeSession,
          hookRunner: createHookRunner({
            hooks: [],
            typedHooks: [
              {
                pluginId: "policy",
                hookName: "before_agent_run",
                handler: mocks.beforeAgentRun,
                source: "test",
              },
            ],
            plugins: [],
          }),
          setActiveSessionSystemPrompt: vi.fn(),
          settingsManager: {
            getCompactionEnabled: () => true,
            getCompactionReserveTokens: () => 77,
          },
        },
        boundary: {
          includeBoundaryTimestamp: false,
          setCurrentUserTimestampOverride: vi.fn(),
        },
        cacheTrace: null,
        contextGuards: {
          observeRequestPressure: vi.fn(async () => ({
            estimatedPromptTokens: 0,
            source: "transcript_estimate",
          })),
        },
        preparedUserTurnMessage: {
          ...makeUserMessage("hello", 100),
          __openclaw: { senderName: "Alice" },
        },
        sessionManager,
        sessionPromptState: {},
        state: sessionRuntimeState,
        toolResultPromptProjectionState: {},
        trajectoryRecorder: null,
        transcriptPolicy: {},
        transport: {
          effectiveAgentTransport: "sse",
          effectiveExtraParams: {},
          streamStrategy: "default",
        },
      },
      systemPrompt: {
        runtimeInfo: { model: "model-1" },
        promptCapabilityToolNames: new Set(["read"]),
      },
      toolCatalog: {
        toolSearch: { compacted: false },
        toolSearchRunPlan: { capabilityToolNames: new Set(["read"]) },
      },
      promptToolPolicy: {
        current: {
          activeToolNames: ["read"],
          callableToolNames: ["read"],
          getPluginToolRoutes: () => new Map(),
          effectiveTools: [{ name: "read" }],
          uncompactedEffectiveTools: [{ name: "read" }],
          tools: [{ name: "read" }],
        },
        apply(toolsAllow: string[] | undefined) {
          Object.assign(this.current, mocks.applyPromptToolsAllow({ toolsAllow }));
          return this.current;
        },
        hasBaselineTools: () => true,
        refresh() {
          return this.current;
        },
      } satisfies FixturePromptToolPolicy,
    },
    preparedStreamRuntime: {
      cache: {},
      history: {
        estimateFixedRequest: createFixedRequestTokenEstimator(),
        contextEnginePromptAuthority: "assembled",
      },
      promptActiveSession: vi.fn(),
      stream: { stopAcceptingSteerMessages },
    },
    lifecycle: { readYieldState: () => yieldState },
  } as unknown as PromptPhaseInput;

  return {
    input,
    order,
    promptState,
    sessionRuntimeState,
    readState: () => ({
      ...promptState,
      ...projectAgentRunAttemptTerminal(executionState.terminal),
    }),
    yieldState,
  };
}
