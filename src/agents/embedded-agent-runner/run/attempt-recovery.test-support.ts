import { vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { AssistantMessage, Model } from "../../../llm/types.js";
import type { EmbeddedAgentEvent } from "../../embedded-agent-subscribe.shared-types.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import { resolveModelExtraParamSources } from "../../model-extra-params.js";
import type { ReplyDeliveryObserver } from "../../reply-completion.js";
import {
  buildEmbeddedRunnerAssistant,
  createMockUsage,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createEmbeddedRunReplayState, type EmbeddedRunReplayState } from "../replay-state.js";
import { createUsageAccumulator } from "../usage-accumulator.js";
import { handleEmbeddedAssistantFailure } from "./assistant-failure.js";
import { recoverEmbeddedRunAttempt } from "./attempt-recovery.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import { createEmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";
import type { RunModelWorkState } from "./retry-budget.js";
import { normalizeEmbeddedRunAttemptResult } from "./run-attempt-result.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";

export const outputLimitDetails = {
  eventType: "response.incomplete",
  stopReason: "length",
  incompleteReason: "max_output_tokens",
};

export const outputLimitScenario = {
  errorCode: "incomplete_tool_call",
  errorMessage: "Responses stream completed with an incomplete terminal tool call",
  diagnostics: [
    {
      type: "openai_responses_terminal",
      timestamp: 1,
      details: outputLimitDetails,
    },
  ],
  usage: createMockUsage(440_445, 128_000),
} satisfies TransportDropScenario;

export const emptyLengthScenario = {
  assistant: buildEmbeddedRunnerAssistant({
    stopReason: "length",
    content: [],
    usage: createMockUsage(1000, 4096),
  }),
} satisfies TransportDropScenario;

export const outputLimitScenarios = [
  outputLimitScenario,
  emptyLengthScenario,
  { ...emptyLengthScenario, trigger: "cron" as const, toolResultText: "NO_REPLY" },
];

export type TransportDropScenario = {
  onTranscriptContinuation?: Parameters<
    typeof recoverEmbeddedRunAttempt
  >[0]["onTranscriptContinuation"];
  continueFromCurrentTranscript?: Awaited<
    ReturnType<typeof createEmbeddedRunSessionPromptState>
  >["continueFromCurrentTranscript"];
  config?: OpenClawConfig;
  effectiveModel?: Model;
  modelWorkState?: RunModelWorkState;
  assertRecoveryActive?: () => void;
  assistant?: AssistantMessage;
  providerOwner?: PreparedProviderFailoverOwner;
  assistantTexts?: string[];
  precedingMessages?: EmbeddedRunAttemptWithReceiptEvidence["messagesSnapshot"];
  afterToolMessages?: EmbeddedRunAttemptWithReceiptEvidence["messagesSnapshot"];
  answerSegments?: EmbeddedRunAttemptWithReceiptEvidence["answerSegments"];
  toolMediaUrls?: string[];
  sourceReplyDelivered?: EmbeddedRunAttemptWithReceiptEvidence["sourceReplyDelivered"];
  trigger?: "cron";
  modelRun?: boolean;
  promptMode?: "none";
  toolResultText?: string;
  preToolText?: string;
  resolveReplyDelivery?: ReplyDeliveryObserver;
  errorMessage?: string;
  errorBody?: string;
  errorCode?: string;
  errorType?: string;
  completedAssistant?: AssistantMessage;
  compactionEnabled?: boolean;
  content?: AssistantMessage["content"];
  diagnostics?: AssistantMessage["diagnostics"];
  activeCount?: number;
  asyncStarted?: boolean;
  codeModeSuspended?: boolean | "before_latest_batch";
  didSendDeterministicApprovalPrompt?: boolean;
  failedToolCallId?: string;
  missingToolResult?: boolean;
  noTools?: boolean;
  lastToolError?: Parameters<typeof makeEmbeddedRunnerAttempt>[0]["lastToolError"];
  pluginHarnessOwnsTransport?: boolean;
  retryAvailable?: boolean;
  retryTransientErrors?: boolean;
  retryConnectionErrors?: boolean;
  replaySafe?: boolean;
  postToolAnswer?: string;
  nextProfileAvailable?: boolean;
  fallbackConfigured?: boolean;
  isFinalFallbackAttempt?: boolean;
  providerRetryMaxDelayMs?: number;
  providerRetryMaxRetries?: number;
  providerRetryMaxWindowMs?: number;
  providerRequestTimeoutExplicit?: boolean;
  runTimeoutMs?: number;
  replayState?: EmbeddedRunReplayState;
  terminal?: Parameters<typeof makeEmbeddedRunnerAttempt>[0]["terminal"];
  usage?: AssistantMessage["usage"];
  terminate?: boolean;
  yieldDetected?: boolean;
  preparedRuntimeSupersededRetries?: number;
  priorEffects?: Partial<EmbeddedRunAttemptWithReceiptEvidence>;
};

function helper(runId: string, owes?: "collection" | "announcement") {
  return {
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    expectsCompletionMessage: owes === "announcement",
    ...(owes === "collection" ? { collector: true as const } : {}),
  };
}

type PriorEffects = NonNullable<TransportDropScenario["priorEffects"]>;

export const collectedHelpers: PriorEffects = {
  acceptedSessionSpawns: ["a", "b", "c", "d"].map((id) => helper(id)),
};

export const settledEffectsOwingReply: [string, PriorEffects][] = [
  [
    "four running collectors",
    { acceptedSessionSpawns: ["a", "b", "c", "d"].map((id) => helper(id, "collection")) },
  ],
  ["four helpers that owe nothing further", collectedHelpers],
  [
    "three collected helpers and one running collector",
    {
      acceptedSessionSpawns: [helper("a"), helper("b"), helper("c"), helper("d", "collection")],
    },
  ],
  [
    "a progress message to the user",
    {
      didSendViaMessagingTool: true,
      messagingToolSentTexts: ["Still working on it."],
      messagingToolSentTargets: [
        { tool: "message", provider: "telegram", to: "source", sourceReplyFinal: false },
      ],
      messagingToolSourceReplyPayloads: [{ text: "Still working on it.", sourceReplyFinal: false }],
    },
  ],
  [
    "a message to another conversation",
    {
      didSendViaMessagingTool: true,
      messagingToolSentTexts: ["Sharing the draft."],
      messagingToolSentTargets: [{ tool: "message", provider: "telegram", to: "other" }],
    },
  ],
  ["a scheduled job", { successfulCronAdds: 1 }],
];

export const settledEffectsCoveringReply: [string, TransportDropScenario][] = [
  [
    "a helper that will announce its result",
    { priorEffects: { acceptedSessionSpawns: [helper("a", "announcement")] } },
  ],
  [
    "collected helpers and one that will announce its result",
    {
      priorEffects: {
        acceptedSessionSpawns: [helper("a"), helper("b"), helper("c", "announcement")],
      },
    },
  ],
  [
    "a pending client tool call",
    { priorEffects: { clientToolCalls: [{ name: "pending", params: {} }] } },
  ],
  ["a yielded turn", { yieldDetected: true }],
  ["a background task still running", { asyncStarted: true }],
  ["a tool media reply", { toolMediaUrls: ["/tmp/reply.png"] }],
  [
    "a final answer sent with the message tool",
    {
      priorEffects: {
        didSendViaMessagingTool: true,
        didDeliverSourceReplyViaMessageTool: true,
        messagingToolSentTexts: ["Here is the answer."],
        messagingToolSentTargets: [
          { tool: "message", provider: "telegram", to: "source", sourceReplyFinal: true },
        ],
        messagingToolSourceReplyPayloads: [{ text: "Here is the answer.", sourceReplyFinal: true }],
      },
    },
  ],
  [
    "collected helpers and a tool-authored reply awaiting delivery",
    {
      priorEffects: {
        acceptedSessionSpawns: [helper("a"), helper("b")],
        sourceReplyDeliveryState: "missing",
        messagingToolSourceReplyPayloads: [
          { text: "Here is the answer.", sourceReplyFinal: true, toolAuthored: true },
        ],
      },
    },
  ],
  [
    "collected helpers and an answer the channel reports as delivered",
    {
      priorEffects: { acceptedSessionSpawns: [helper("a"), helper("b")] },
      resolveReplyDelivery: async () => "delivered",
    },
  ],
];

export const disabledCompactionRuntime = {
  prepareRecoveryOwner: () => {
    throw new Error("Compaction is disabled in this recovery fixture");
  },
  runOwnsCompactionAfterHook: async () => {},
};

export async function recoverAfterTransportDrop(scenario: TransportDropScenario = {}) {
  const toolName = scenario.replaySafe ? "read" : "exec";
  const toolCalls = scenario.noTools ? [] : ["call_1", "call_2"];
  const toolAssistant = buildEmbeddedRunnerAssistant({
    stopReason: "toolUse",
    content: toolCalls.map((id) => ({
      type: "toolCall",
      id,
      name: toolName,
      arguments: toolName === "read" ? { path: "note.txt" } : { command: "touch note.txt" },
    })),
  });
  const erroredAssistant =
    scenario.assistant ??
    buildEmbeddedRunnerAssistant({
      stopReason: scenario.terminal?.kind === "timeout" ? "aborted" : "error",
      errorMessage:
        scenario.errorMessage ??
        (scenario.terminal?.kind === "timeout" ? "LLM request timed out." : "WebSocket error"),
      errorBody: scenario.errorBody,
      errorCode: scenario.errorCode,
      errorType: scenario.errorType,
      diagnostics:
        scenario.diagnostics ??
        ([
          {
            type: "provider_transport_failure",
            error: { message: "WebSocket error" },
            details: { phase: "after_message_stream_start" },
          },
        ] as never),
      content: scenario.content ?? [{ type: "thinking", thinking: "checking the results" }],
      usage: scenario.usage ?? createMockUsage(0, 0),
    });
  const { provider, model: modelId } = erroredAssistant;
  const messagesSnapshot = [
    ...(scenario.precedingMessages ?? []),
    { role: "user", content: "why is it unauthorized?" },
    ...(scenario.preToolText
      ? [
          buildEmbeddedRunnerAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: scenario.preToolText }],
          }),
        ]
      : []),
    ...(toolCalls.length > 0 ? [toolAssistant] : []),
    ...toolCalls
      .filter((id) => !scenario.missingToolResult || id !== "call_2")
      .map((id) => ({
        role: "toolResult",
        toolCallId: id,
        toolName,
        isError: id === scenario.failedToolCallId,
        content: scenario.toolResultText
          ? [{ type: "text", text: scenario.toolResultText }]
          : undefined,
      })),
    ...(scenario.afterToolMessages ?? []),
    ...(scenario.postToolAnswer
      ? [
          buildEmbeddedRunnerAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: scenario.postToolAnswer }],
          }),
        ]
      : []),
    erroredAssistant,
  ] as never;
  const rawAttempt: EmbeddedRunAttemptWithReceiptEvidence = makeEmbeddedRunnerAttempt({
    ...scenario.priorEffects,
    assistantTexts: scenario.assistantTexts ?? (scenario.preToolText ? [scenario.preToolText] : []),
    toolMediaUrls: scenario.toolMediaUrls,
    sourceReplyDelivered: scenario.sourceReplyDelivered,
    messagesSnapshot,
    toolMetas: [
      ...(scenario.codeModeSuspended === "before_latest_batch"
        ? [{ toolCallId: "call_0", toolName, codeModeSuspended: true }]
        : []),
      ...toolCalls.map((toolCallId) => ({
        toolCallId,
        toolName,
        replaySafe: toolName === "read",
        asyncStarted: scenario.asyncStarted || undefined,
        terminate: scenario.terminate || undefined,
        codeModeSuspended: scenario.codeModeSuspended === true || undefined,
      })),
    ] as never,
    lastAssistant: erroredAssistant,
    currentAttemptAssistant: erroredAssistant,
    currentAttemptCompletedAssistant: scenario.completedAssistant,
    lastToolError: scenario.lastToolError,
    didSendDeterministicApprovalPrompt: scenario.didSendDeterministicApprovalPrompt,
    itemLifecycle: {
      startedCount: toolCalls.length,
      completedCount: toolCalls.length,
      activeCount: scenario.activeCount ?? 0,
    },
    ...(scenario.terminal ? { terminal: scenario.terminal } : {}),
    ...(scenario.yieldDetected ? { yieldDetected: true } : {}),
    providerRetryMaxDelayMs: scenario.providerRetryMaxDelayMs,
    providerRetryMaxRetries:
      scenario.retryAvailable === false ? 0 : scenario.providerRetryMaxRetries,
    providerRequestTimeoutExplicit: scenario.providerRequestTimeoutExplicit,
  });
  rawAttempt.providerRetryMaxWindowMs = scenario.providerRetryMaxWindowMs;
  rawAttempt.currentAttemptReplayMetadata = rawAttempt.replayMetadata;
  rawAttempt.answerSegments = scenario.answerSegments;
  rawAttempt.lastAssistantMessageStartIndex = 2;
  const attempt = normalizeEmbeddedRunAttemptResult(rawAttempt);
  const terminalState = resolveEmbeddedRunAttemptTerminalState({
    attempt,
    assistant: erroredAssistant,
  });
  const markOwnedTranscriptRetry = vi.fn();
  const continueFromCurrentTranscript = vi.fn(scenario.continueFromCurrentTranscript);
  const contextRecoveryState = createEmbeddedRunContextRecoveryState();
  const onAgentEvent = vi.fn<(event: EmbeddedAgentEvent) => void>();
  const failoverRetryController = createEmbeddedRunFailoverRetryController({
    runInput: {
      runParams: {
        runId: "run:transport-drop",
        onAgentEvent: (event: EmbeddedAgentEvent): void => onAgentEvent(event),
        config: scenario.config,
        timeoutMs: scenario.runTimeoutMs,
        retryConnectionErrors: scenario.retryConnectionErrors,
        isFinalFallbackAttempt: scenario.isFinalFallbackAttempt,
      } as Parameters<typeof createEmbeddedRunFailoverRetryController>[0]["runInput"]["runParams"],
      globalLane: "test",
      agentDir: "/tmp/provider-recovery-test",
      fallbackConfigured: scenario.fallbackConfigured ?? false,
      startedAtMs: Date.now(),
    },
    preparedRuntime: {
      provider,
      modelId,
      profileFailureStore: { version: 1, profiles: {} },
      snapshot: () => ({
        lastProfileId: undefined,
        pluginHarnessOwnsTransport: scenario.pluginHarnessOwnsTransport ?? false,
        agentHarness: { id: "embedded" },
        effectiveModel: scenario.effectiveModel,
      }),
      getApiKeyInfo: () => null,
      advanceAttemptAuthProfile: vi.fn(async () => scenario.nextProfileAvailable ?? false),
    },
    getSessionId: () => "session:transport-drop",
  });
  failoverRetryController.observeAttempt(attempt);
  vi.spyOn(failoverRetryController, "advanceAuthProfile");
  vi.spyOn(failoverRetryController, "maybeMarkAuthProfileFailure");
  const runtime = {
    attemptedThinking: new Set(["off"]),
    thinkLevel: "off",
    thinking: { kind: "resolved", level: "off" },
    agentHarness: { id: "openclaw" },
    outerContextTokenMeta: {},
    contextTokenBudget: scenario.compactionEnabled ? 200_000 : undefined,
    pluginHarnessOwnsTransport: scenario.pluginHarnessOwnsTransport ?? false,
    providerRuntimeHandle: scenario.providerOwner ? { plugin: scenario.providerOwner } : undefined,
  };
  const onTranscriptContinuation = scenario.onTranscriptContinuation ?? vi.fn();
  const recover = () =>
    recoverEmbeddedRunAttempt({
      runtime,
      onTranscriptContinuation,
      runInput: {
        runParams: {
          config: scenario.config ?? {},
          agentId: "main",
          trigger: scenario.trigger,
          retryTransientErrors: scenario.retryTransientErrors,
          modelRun: scenario.modelRun,
          promptMode: scenario.promptMode,
          isFinalFallbackAttempt: scenario.isFinalFallbackAttempt,
          modelWorkState: scenario.modelWorkState,
          resolveReplyDelivery: scenario.resolveReplyDelivery,
          sessionId: "session:transport-drop",
          sessionPersistence: "detached",
          runId: "run:transport-drop",
          onAgentEvent,
        },
        resolvedSessionKey: "agent:main:transport-drop",
        fallbackConfigured: scenario.fallbackConfigured ?? false,
        suspendForFailure: vi.fn(),
        startedAtMs: Date.now(),
        laneController: { throwIfAborted: vi.fn() },
      },
      preparedRuntime: {
        provider,
        modelId,
        model: { id: modelId },
        continueAfterRepetition: resolveModelExtraParamSources({
          config: scenario.config,
          provider,
          modelId,
          agentId: "main",
        }).continueAfterRepetition,
        genericCompactionRecoveryAllowed: scenario.compactionEnabled ?? false,
        setThinkLevel: vi.fn(),
        maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => false),
        refreshTransportForConnectionError: vi.fn(async () => {}),
        snapshot: () => runtime,
      },
      normalizedAttempt: {
        replayState: scenario.replayState ?? createEmbeddedRunReplayState(),
        attempt,
        sessionIdUsed: attempt.sessionIdUsed,
        attemptAssistant: erroredAssistant,
        currentAttemptAssistant: erroredAssistant,
        currentAttemptCompletedAssistant: scenario.completedAssistant,
        assistantErrorText: erroredAssistant.errorMessage,
        terminalState,
        setTerminalLifecycleMeta: vi.fn(),
        attemptCompactionCount: 0,
        activeErrorContext: { provider, model: modelId },
        resolveReplayInvalidForAttempt: () => true,
        canRestartForLiveSwitch: false,
      },
      runtimePlan: { auth: {} },
      sessionPromptState: {
        sessionFile: "/tmp/session.jsonl",
        activePrompt: { internal: false },
        withSessionWriterContext: (run: () => Promise<unknown>) => run(),
        recordOutputLimitNotice: vi.fn(async () => {}),
        settleOwnedTranscriptProjection: vi.fn(async () => {}),
        markOwnedTranscriptRetry,
        continueFromCurrentTranscript,
      },
      failoverRetryController,
      compactionRuntime: {
        ...disabledCompactionRuntime,
        assertRecoveryActive:
          scenario.assertRecoveryActive ??
          (() => {
            throw new Error("overflow compaction requested");
          }),
      },
      contextRecoveryState,
      usageAccumulator: createUsageAccumulator(),
      lastRunPromptUsage: undefined,
      runtimeAuthRetry: false,
      codexAppServerRecoveryRetryAvailable: false,
      codexAppServerRecoveryRetries: 0,
      preparedRuntimeSupersededRetries: scenario.preparedRuntimeSupersededRetries ?? 0,
      lastRetryFailoverReason: null,
      traceAttempts: [],
      sessionAgentId: "main",
    } as never);
  const recovery = await recover();
  return {
    recovery,
    recover,
    onTranscriptContinuation,
    attempt,
    erroredAssistant,
    markOwnedTranscriptRetry,
    continueFromCurrentTranscript,
    contextRecoveryState,
    failoverRetryController,
    onAgentEvent,
  };
}

export function handleAssistantFailureAfterRecovery(
  fixture: Awaited<ReturnType<typeof recoverAfterTransportDrop>>,
  previousRetryFailoverReason: Parameters<
    typeof handleEmbeddedAssistantFailure
  >[0]["previousRetryFailoverReason"] = null,
) {
  const { attempt, erroredAssistant: assistant, failoverRetryController: failover } = fixture;
  return handleEmbeddedAssistantFailure({
    runInput: {
      runParams: {
        sessionId: "session:transport-drop",
        sessionFile: "/tmp/provider-recovery-test/session.jsonl",
        runId: "run:transport-drop",
        workspaceDir: "/tmp/provider-recovery-test",
        prompt: "Continue",
        timeoutMs: 60_000,
      },
      fallbackConfigured: true,
      suspendForFailure: vi.fn(),
      agentDir: "/tmp/provider-recovery-test",
      isProbeSession: false,
    },
    normalizedAttempt: {
      attempt,
      attemptAssistant: assistant,
      currentAttemptAssistant: assistant,
      terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
      activeErrorContext: { provider: "openai", model: "synthetic-model" },
    },
    preparedRuntime: {
      provider: "openai",
      modelId: "synthetic-model",
      model: { id: "synthetic-model" },
      attemptAuthProfileStore: { version: 1, profiles: {} },
      maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => false),
    },
    runtime: {
      attemptedThinking: new Set(["off"]),
      thinkLevel: "off",
      lastProfileId: undefined,
      pluginHarnessOwnsTransport: false,
    },
    providerOwner: undefined,
    getThinkLevel: () => "off",
    runtimeAuthRetry: false,
    failover,
    emptyErrorRetries: 0,
    overloadProfileRotations: 0,
    previousRetryFailoverReason,
    traceAttempts: [],
    suspensionSessionId: "session:transport-drop",
    settledToolContinuation:
      fixture.recovery.action === "proceed" ? fixture.recovery.settledToolContinuation : undefined,
  });
}
