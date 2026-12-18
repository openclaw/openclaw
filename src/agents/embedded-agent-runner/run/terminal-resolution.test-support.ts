import { expect, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { resolveRawAssistantAnswerText } from "../../../shared/assistant-answer-text.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { prepareAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { resolveCurrentAttemptAssistant } from "./attempt-terminal-evidence.js";
import { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { createEmbeddedRunTerminalRetryState } from "./terminal-retry-state.js";

export type TerminalInput = Parameters<typeof resolveEmbeddedRunTerminal>[0] &
  Partial<Parameters<typeof resolveEmbeddedRunTerminal>[0]["prepared"]>;
type TerminalInputOverrides = Omit<
  Partial<TerminalInput>,
  "runParams" | "retryState" | "sessionPromptState"
> & {
  runParams?: Partial<TerminalInput["runParams"]>;
  retryState?: Partial<TerminalInput["retryState"]>;
  sessionPromptState?: Partial<TerminalInput["sessionPromptState"]>;
  assistant?: Parameters<typeof assistantAttempt>[0];
  attemptOverrides?: Parameters<typeof assistantAttempt>[1];
};

export function emptyAssistant(overrides: Parameters<typeof buildEmbeddedRunnerAssistant>[0] = {}) {
  return textAssistant("", overrides);
}

export function textAssistant(
  text: string,
  overrides: Parameters<typeof buildEmbeddedRunnerAssistant>[0] = {},
) {
  return buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }], ...overrides });
}

export function assistantAttempt(
  assistant: ReturnType<typeof buildEmbeddedRunnerAssistant> | undefined,
  overrides: Parameters<typeof makeEmbeddedRunnerAttempt>[0] = {},
) {
  return makeEmbeddedRunnerAttempt({
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...overrides,
  });
}

type Resolution = Awaited<ReturnType<typeof resolveEmbeddedRunTerminal>>;
export function expectComplete(
  result: Resolution,
): asserts result is Extract<Resolution, { action: "complete" }> {
  expect(result.action).toBe("complete");
  if (result.action !== "complete") {
    throw new Error("expected terminal resolution to complete");
  }
}

export function makeTerminalInput(input: TerminalInputOverrides = {}): TerminalInput {
  const { assistant: suppliedAssistant, attemptOverrides, ...overrides } = input;
  const assistant = suppliedAssistant ?? overrides.attemptAssistant ?? emptyAssistant();
  const attempt =
    overrides.attempt ??
    ("assistant" in input
      ? assistantAttempt(suppliedAssistant, attemptOverrides)
      : makeEmbeddedRunnerAttempt({
          lastAssistant: assistant,
          currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
        }));
  const profileStore = { version: 1, profiles: {} };
  const runParams = {
    sessionId: "session:terminal-resolution",
    sessionKey: "agent:main:terminal-resolution",
    runId: "run:terminal-resolution",
    ...(overrides.runParams?.messageProvider === undefined ? { messageChannel: "telegram" } : {}),
    agentDir: "/tmp/openclaw-terminal-resolution",
    workspaceDir: "/tmp/openclaw-terminal-resolution",
    prompt: "Finish the current turn.",
    timeoutMs: 1_000,
    ...overrides.runParams,
  } satisfies TerminalInput["runParams"];
  const base = {
    runParams,
    attempt,
    attemptAssistant: resolveCurrentAttemptAssistant(attempt),
    activeErrorContext: { provider: "openai", model: "gpt-5.6-luna" },
    modelApi: "openai-responses",
    executionContract: undefined,
    terminalState: resolveEmbeddedRunAttemptTerminalState({
      attempt,
      assistant: resolveCurrentAttemptAssistant(attempt),
    }),
    payloadsWithToolMedia: [],
    agentMeta: { sessionId: runParams.sessionId, provider: "openai", model: "gpt-5.6-luna" },
    attemptCompactionCount: 0,
    replayState: { ...attempt.replayMetadata, replayInvalid: false },
    sessionPromptState: {
      activePrompt: { persisted: true, internal: false },
      suppressNextUserMessagePersistence: false,
      activateInternalPrompt: vi.fn(),
      markOwnedTranscriptRetry: vi.fn(),
      activateCompactionContinuation: vi.fn(),
      clearCompactionContinuation: vi.fn(),
    },
    readTerminalToolPresentation: () => undefined,
    resolveReplayInvalid: () => false,
    setTerminalLifecycleMeta: vi.fn(),
    maybeMarkAuthProfileFailure: vi.fn(async () => undefined),
    assistantProfileFailureReason: null,
    startedAtMs: Date.now(),
    provider: "openai",
    modelId: "gpt-5.6-luna",
    modelTransportId: "gpt-5.6-luna",
    modelTransportApi: "openai-responses",
    requestTransportOverrides: "none",
    profileFailureStore: profileStore,
    attemptAuthProfileStore: profileStore,
    apiKeyInfo: null,
    agentHarnessId: "builtin-openclaw",
    settledTurnFinalizationOutcome: "not-attempted",
    pluginHarnessOwnsTransport: false,
    pluginHarnessOwnsAuthBootstrap: false,
    reportedModelRef: { provider: "openai", model: "gpt-5.6-luna" },
    traceAttempts: [],
    thinkLevel: "off",
    contextRecoveryState: createEmbeddedRunContextRecoveryState(),
  } satisfies Omit<TerminalInput, "retryState" | "prepared">;
  return {
    ...base,
    ...overrides,
    prepared: {
      payloads: [],
      recoveredFinalAssistantPayloadsAfterPromptTimeout: undefined,
      finalAssistantRawText: undefined,
      attemptToolSummary: undefined,
      runToolSummary: undefined,
      failureSignal: undefined,
      replyDeliveryState: "missing",
      sourceReplyDeliveryState: "missing",
      timedOutDuringPrompt: false,
      hasSuccessfulFinalAssistantAfterPromptTimeout: false,
      hasPartialAssistantTextAfterPromptTimeout: false,
      finalAssistantMessageRawText: undefined,
      terminalToolFailure: undefined,
      preparedTerminalReply:
        attempt.preparedTerminalReply ??
        prepareAgentRunTerminalReply({
          rawText:
            overrides.finalAssistantRawText ??
            overrides.finalAssistantVisibleText ??
            resolveRawAssistantAnswerText(resolveCurrentAttemptAssistant(attempt)),
        }),
      ...base,
      ...overrides,
      ...overrides.prepared,
      payloadsForVisibleCompletion:
        overrides.prepared?.payloadsForVisibleCompletion ??
        overrides.payloadsForVisibleCompletion ??
        overrides.payloadsWithToolMedia ??
        [],
      finalAssistantVisibleText:
        overrides.prepared?.finalAssistantVisibleText ?? overrides.finalAssistantVisibleText ?? "",
    },
    runParams,
    sessionPromptState: { ...base.sessionPromptState, ...overrides.sessionPromptState },
    retryState: { ...createEmbeddedRunTerminalRetryState(), ...overrides.retryState },
  };
}

export function resolveTerminal(overrides: TerminalInputOverrides) {
  return resolveEmbeddedRunTerminal(makeTerminalInput(overrides));
}

export async function resolveTerminalText(overrides: TerminalInputOverrides) {
  const resolved = await resolveTerminal(overrides);
  expectComplete(resolved);
  return resolved.result.payloads?.[0]?.text;
}

/**
 * A Telegram group turn that sent `text` to its source with final=false and then got an
 * already_pending sessions_yield result. With an armed child wake, installMessageToolTerminalHook
 * terminates the turn at that result; without one the model goes on and ends with empty text.
 * The result comes from the real terminal preparation and resolution.
 */
export async function resolveSourceSendTurn(
  text: string,
  {
    wakeArmed = true,
    failure,
    expectation = "required",
  }: { wakeArmed?: boolean; failure?: Error; expectation?: "required" | "optional" } = {},
) {
  const assistant = (overrides: Parameters<typeof buildEmbeddedRunnerAssistant>[0]) =>
    buildEmbeddedRunnerAssistant({ provider: "openai", model: "gpt-5.6-luna", ...overrides });
  const send = {
    type: "toolCall" as const,
    id: "send-1",
    name: "message",
    arguments: { action: "send", message: text, final: false },
  };
  const yieldCall = {
    type: "toolCall" as const,
    id: "yield-1",
    name: "sessions_yield",
    arguments: {},
  };
  const pending = {
    status: "already_pending",
    pendingChildren: [
      { runId: "earlier", childSessionKey: "agent:main:subagent:a", state: "running", wakeArmed },
    ],
  };
  const yieldAssistant = assistant({ stopReason: "toolUse", content: [yieldCall] });
  const final = wakeArmed
    ? yieldAssistant
    : assistant({ stopReason: "stop", content: [{ type: "text", text: "" }] });
  const toolMetas = [
    { toolName: send.name, toolCallId: send.id },
    {
      toolName: yieldCall.name,
      toolCallId: yieldCall.id,
      ...(wakeArmed ? { terminate: true } : {}),
    },
  ];
  const attempt = assistantAttempt(final, {
    toolMetas,
    itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
    messagesSnapshot: [
      { role: "user", content: [{ type: "text", text: "What changed?" }], timestamp: 0 },
      assistant({ stopReason: "toolUse", content: [send] }),
      makeTextToolResult(send.id, send.name, "Sent.", false, 0),
      yieldAssistant,
      makeTextToolResult(yieldCall.id, yieldCall.name, JSON.stringify(pending), false, 0),
      ...(wakeArmed ? [] : [final]),
    ],
    didSendViaMessagingTool: true,
    messagingToolSentTexts: [text],
    messagingToolSentTargets: [
      {
        tool: "message",
        provider: "telegram",
        to: "telegram:-1001",
        text,
        sourceReplyFinal: false,
      },
    ],
    sourceReplyDeliveryState: "missing",
    ...(failure
      ? { terminal: { kind: "failed" as const, source: "prompt" as const, error: failure } }
      : {}),
  });
  const input = makeTerminalInput({
    attempt,
    runParams: {
      trigger: "user",
      sessionKey: "agent:main:telegram:group:-1001",
      sourceReplyDeliveryMode: "automatic",
      terminalReplyExpectation: expectation,
    },
  });
  input.prepared = await prepareAttempt({
    runParams: input.runParams,
    admittedRunContext: createTestAdmittedRunContext("run:terminal-resolution"),
    attempt,
    currentAttemptCompletedAssistant: final,
    provider: "openai",
    model: "gpt-5.6-luna",
    activeErrorContext: input.activeErrorContext,
    authProfileStore: input.profileFailureStore,
    contextRecoveryState: input.contextRecoveryState,
    terminalState: input.terminalState,
  });
  return resolveEmbeddedRunTerminal(input);
}
