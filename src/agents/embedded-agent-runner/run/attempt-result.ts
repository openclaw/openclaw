import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { classifyPlainTextToolCall } from "../../../../packages/tool-call-repair/src/index.js";
import { freezeDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { isTransientNetworkError } from "../../../infra/retryable-network-errors.js";
import {
  extractAssistantTextForPhase,
  extractAssistantTranscriptSourceText,
} from "../../../shared/chat-message-content.js";
import type { UltrafastFallback } from "../../../shared/fast-mode.js";
import { findCodeRegions, isInsideCode } from "../../../shared/text/code-regions.js";
import { readAccessProgramFallback } from "../../access-program-fallback.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { prepareTerminalAssistantReply } from "../../assistant-terminal-reply.js";
import type { CompletedAssistantAnswer } from "../../embedded-agent-subscribe.handlers.types.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { isCloudCodeAssistFormatError } from "../../failover/classify-core.js";
import {
  INCOMPLETE_ASSISTANT_STREAM_RE,
  TERMINATED_TRANSPORT_MESSAGE_RE,
} from "../../failover/message-patterns.js";
import { captureAgentPluginRuntimeRefresh } from "../../plugin-runtime-refresh.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import type { AgentRuntimeModelAttempt } from "../../runtime-plan/types.js";
import { markCoreTtsAttemptResult } from "../../tools/tts-tool-result-provenance.js";
import { log } from "../logger.js";
import { observeReplayMetadata, replayMetadataFromState } from "../replay-state.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import { finalizeEmbeddedAttempt } from "./attempt-finalize.js";
import type { EmbeddedAttemptPromptState } from "./attempt-prompt-phase.js";
import type { PreparedStreamRuntime } from "./attempt-stream-runtime.types.js";
import type { settleEmbeddedAttemptStream } from "./attempt-stream-settle.js";
import {
  buildAttemptReplayMetadata,
  hasAttemptTerminalState,
  resolveCurrentAttemptAssistant,
} from "./attempt-terminal-evidence.js";
import { isRunnerToolCallBlock } from "./attempt-tool-call-block-type.js";
import { resolveToolCallName } from "./attempt-tool-call-name-resolution.js";
import { hasComposedVisibleAnswerAfterSettledTools } from "./incomplete-turn-classification.js";
import { shouldTreatEmptyAssistantReplyAsSilent } from "./incomplete-turn-recovery.js";
import { readSubscriptionCompletionEvidence } from "./subscription-completion-evidence.js";
import { shouldDeferHooksForSupersededPreparedRuntime } from "./superseded-runtime-recovery.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type EmbeddedAttemptSubscription = ReturnType<typeof subscribeEmbeddedAgentSession>;

export function createAttemptCarryover() {
  let latestMcpAppChannelView: EmbeddedRunAttemptResult["latestMcpAppChannelView"];
  let latestMcpConnectAction: EmbeddedRunAttemptResult["latestMcpConnectAction"];
  let modelAttempt: AgentRuntimeModelAttempt | undefined;
  return {
    apply(
      attempt: Pick<
        EmbeddedRunAttemptResult,
        "latestMcpAppChannelView" | "latestMcpConnectAction" | "modelAttempt"
      >,
    ): void {
      modelAttempt = attempt.modelAttempt;
      latestMcpAppChannelView = attempt.latestMcpAppChannelView ?? latestMcpAppChannelView;
      attempt.latestMcpAppChannelView = latestMcpAppChannelView;
      latestMcpConnectAction = attempt.latestMcpConnectAction ?? latestMcpConnectAction;
      attempt.latestMcpConnectAction = latestMcpConnectAction;
    },
    get modelAttempt() {
      return modelAttempt;
    },
  };
}

export type EmbeddedRunAttemptWithReceiptEvidence = EmbeddedRunAttemptResult & {
  answerSegments?: EmbeddedAttemptSubscription["answerSegments"];
  keptAnswer?: CompletedAssistantAnswer;
  successfulNestedToolNames?: string[];
  ultrafastFallback?: UltrafastFallback;
};

function resolveSettledTurnFinalizationContext(params: {
  assistant: EmbeddedRunAttemptResult["currentAttemptCompletedAssistant"];
  assistantTexts: readonly string[];
  answerSegments?: EmbeddedAttemptSubscription["answerSegments"];
  messagesSnapshot: EmbeddedRunAttemptResult["messagesSnapshot"];
  terminal: EmbeddedRunAttemptResult["terminal"];
}): EmbeddedRunAttemptResult["settledTurnFinalizationContext"] {
  const terminal = projectAgentRunAttemptTerminal(params.terminal);
  const failure =
    terminal.promptErrorSource === "prompt"
      ? terminal.promptError
      : params.assistant?.stopReason === "error"
        ? { message: params.assistant.errorMessage, code: params.assistant.errorCode }
        : undefined;
  if (
    terminal.aborted ||
    terminal.timedOut ||
    terminal.timedOutDuringCompaction ||
    terminal.timedOutDuringToolExecution ||
    (terminal.promptErrorSource !== null && terminal.promptErrorSource !== "prompt") ||
    !isTransientSettledTurnFailure(failure)
  ) {
    return undefined;
  }
  if (hasComposedVisibleAnswerAfterSettledTools(params)) {
    return undefined;
  }
  if (!params.messagesSnapshot.some((message) => message.role === "toolResult")) {
    return undefined;
  }
  return {
    source: "openclaw-transcript",
    messages: Object.freeze([...params.messagesSnapshot]),
  };
}

function isTransientSettledTurnFailure(failure: unknown): boolean {
  if (isTransientNetworkError(failure)) {
    return true;
  }
  const message =
    typeof failure === "object" &&
    failure !== null &&
    "message" in failure &&
    typeof failure.message === "string"
      ? failure.message.trim()
      : "";
  return (
    INCOMPLETE_ASSISTANT_STREAM_RE.test(message) || TERMINATED_TRANSPORT_MESSAGE_RE.test(message)
  );
}

// vLLM returns a Qwen call whose argument quotes call tags as plain text, so the quoted
// closers cannot delimit the call. Its template puts `<function=NAME>`, `<parameter=NAME>`
// and the final `</parameter>` and `</function>` on their own lines. When the reply ends in
// such closers, take the first such opener of an offered tool that no line-start closer pair
// outside code closes earlier; later openers sit inside its argument. Neither the opener nor
// the final closers may sit in code.
function findQuotingTextToolCallName(
  text: string,
  isOffered: (name: string) => boolean,
): string | undefined {
  const closer =
    /(?<=\n)[^\S\n]*<\/parameter>[^\S\n]*\n[^\S\n]*<\/function>\s*(?:<\/?tool_calls?>\s*)*$/i.exec(
      text,
    );
  if (!closer) {
    return undefined;
  }
  const codeRegions = findCodeRegions(text);
  if (isInsideCode(closer.index, codeRegions)) {
    return undefined;
  }
  const lastClose =
    Array.from(
      text
        .slice(0, closer.index)
        .matchAll(/\n[^\S\n]*<\/parameter>[^\S\n]*\n[^\S\n]*<\/function>/gi),
    ).findLast((match) => !isInsideCode(match.index + 1, codeRegions))?.index ?? -1;
  return Array.from(
    text.matchAll(
      /^[^\S\n]*<function=([^<>\s]+)>[^\S\n]*\n[^\S\n]*<parameter=[^<>\n]+>[^\S\n]*\n/gm,
    ),
  ).find(
    (match) =>
      match.index > lastClose &&
      isOffered(match[1] ?? "") &&
      !isInsideCode(match.index, codeRegions),
  )?.[1];
}

export function completeEmbeddedAttemptResult(
  input: EmbeddedAttemptExecutionPhaseInput & { preparedStreamRuntime: PreparedStreamRuntime },
  settled: Awaited<ReturnType<typeof settleEmbeddedAttemptStream>>,
  prompt: EmbeddedAttemptPromptState &
    Pick<
      EmbeddedRunAttemptResult,
      | "messagesSnapshot"
      | "sessionIdUsed"
      | "sessionFileUsed"
      | "beforeAgentFinalizeRevisionReason"
      | "promptTimeoutOutcome"
    >,
): EmbeddedRunAttemptWithReceiptEvidence {
  const { attempt } = input;
  const { sessionRuntime, bootstrap, systemPrompt } = input.prepared;
  const {
    agentSession: { clientToolCallSlots, hasDeliveredSourceReply, hookRunner },
    trajectoryRecorder,
  } = sessionRuntime;
  const { subscription, deferredLifecycleOwner } = input.preparedStreamRuntime.stream;
  const { bootstrapPromptWarning } = bootstrap;
  const hookAgentId = input.setup.sessionAgentId;
  const state = {
    agentTerminal: input.state.agentTerminal,
    terminal: input.state.terminal,
    requestBoundaryCompacted: prompt.requestBoundaryCompacted,
    engineCompactionRequested: prompt.engineCompactionRequested,
    sessionIdUsed: prompt.sessionIdUsed,
    sessionFileUsed: prompt.sessionFileUsed,
    diagnosticTrace: input.diagnostics.diagnosticTrace,
    systemPromptReport: systemPrompt.systemPromptReport,
    finalPromptText: prompt.finalPromptText,
    messagesSnapshot: prompt.messagesSnapshot,
    ...(prompt.beforeAgentFinalizeRevisionReason
      ? { beforeAgentFinalizeRevisionReason: prompt.beforeAgentFinalizeRevisionReason }
      : {}),
    lastAssistant: settled.lastAssistant,
    currentAttemptAssistant: settled.currentAttemptAssistant,
    currentAttemptCompletedAssistant: settled.currentAttemptCompletedAssistant,
    hasSuccessfulModelResponse: subscription.hasSuccessfulModelResponse(),
    successfulNestedToolNames: settled.successfulNestedToolNames,
    attemptUsage: settled.attemptUsage,
    promptCache: sessionRuntime.state.promptCache,
    contextBudgetStatus: prompt.contextBudgetStatus,
    yieldDetected: input.lifecycle.readYieldState().yieldDetected,
    yieldAcknowledgment: input.lifecycle.readYieldState().yieldAcknowledgment,
    yieldMessageWaitRegistered: input.lifecycle.readYieldState().yieldMessageWaitRegistered,
    yieldExecWakeArmed: input.lifecycle.readYieldState().yieldExecWakeArmed,
    didDeliverSourceReplyViaMessageTool: hasDeliveredSourceReply(),
  };
  const terminal = projectAgentRunAttemptTerminal(state.terminal);
  const { assistantTexts, setTerminalLifecycleMeta } = subscription;
  const evidence = readSubscriptionCompletionEvidence(subscription);

  const deferCompletionHooksForSupersededRuntime = shouldDeferHooksForSupersededPreparedRuntime({
    attempt,
    terminal: state.terminal,
    currentAttemptAssistant: state.currentAttemptAssistant,
    currentAttemptCompletedAssistant: state.currentAttemptCompletedAssistant,
    messagesSnapshot: state.messagesSnapshot,
    subscription,
    yieldDetected: state.yieldDetected,
    hasClientToolCalls: clientToolCallSlots.some((slot) => slot.completed && Boolean(slot.params)),
  });

  if (
    !attempt.inputAlreadyDelivered &&
    attempt.operation !== "settled-tool-finalization" &&
    hookRunner?.hasHooks("llm_output") &&
    terminal.promptErrorSource !== "hook:before_agent_run" &&
    !deferCompletionHooksForSupersededRuntime &&
    !(state.terminal.kind === "ok" && captureAgentPluginRuntimeRefresh().continuesAfterAttempt())
  ) {
    const contextWindow = {
      ...(attempt.contextWindowInfo?.tokens
        ? { contextTokenBudget: attempt.contextWindowInfo.tokens }
        : {}),
      ...(attempt.contextWindowInfo?.source
        ? { contextWindowSource: attempt.contextWindowInfo.source }
        : {}),
      ...(attempt.contextWindowInfo?.referenceTokens
        ? { contextWindowReferenceTokens: attempt.contextWindowInfo.referenceTokens }
        : {}),
    };
    hookRunner
      .runLlmOutput(
        {
          runId: attempt.runId,
          sessionId: attempt.sessionId,
          provider: attempt.provider,
          model: attempt.modelId,
          ...contextWindow,
          resolvedRef:
            attempt.runtimePlan?.observability.resolvedRef ??
            `${attempt.provider}/${attempt.modelId}`,
          ...(attempt.runtimePlan?.observability.harnessId
            ? { harnessId: attempt.runtimePlan.observability.harnessId }
            : {}),
          assistantTexts,
          lastAssistant: state.lastAssistant,
          usage: state.attemptUsage,
        },
        {
          ...buildEmbeddedAgentHookContext(
            attempt,
            hookAgentId,
            freezeDiagnosticTraceContext(state.diagnosticTrace),
          ),
          ...contextWindow,
        },
      )
      .catch((err: unknown) => {
        log.warn(`llm_output hook failed: ${String(err)}`);
      });
  }

  const { messagingToolSentMediaUrls } = evidence;
  const sentMediaUrls = new Set(messagingToolSentMediaUrls.map((url) => url.trim()));
  const toolAutoDeliveryMediaUrls = subscription
    .getToolAutoDeliveryMediaUrls()
    .filter((url) => !sentMediaUrls.has(url.trim()));
  const observedReplayMetadata = buildAttemptReplayMetadata({ ...evidence, toolMetas: [] });
  const replayMetadata = replayMetadataFromState(
    observeReplayMetadata(subscription.getReplayState(), observedReplayMetadata),
  );
  const currentAttemptReplayMetadata = buildAttemptReplayMetadata(evidence);
  const completedClientToolCalls = clientToolCallSlots.flatMap((slot) =>
    slot.completed && slot.params ? [{ name: slot.name, params: slot.params }] : [],
  );
  const clientToolCalls =
    completedClientToolCalls.length > 0 ? completedClientToolCalls : undefined;
  const terminalAssistant = state.currentAttemptCompletedAssistant ?? state.currentAttemptAssistant;
  const closingReply = prepareTerminalAssistantReply(terminalAssistant);
  const settledTurnFinalizationContext = resolveSettledTurnFinalizationContext({
    assistant: state.currentAttemptCompletedAssistant ?? state.currentAttemptAssistant,
    assistantTexts,
    answerSegments: subscription.answerSegments,
    messagesSnapshot: state.messagesSnapshot,
    terminal: state.terminal,
  });
  const keptAnswer = evidence.keptAnswer;
  const keptReply = keptAnswer ? prepareTerminalAssistantReply(keptAnswer.assistant) : closingReply;
  const finalPresentation = input.preparedStreamRuntime.stream.getFinalPresentation(
    keptAnswer?.assistant ?? terminalAssistant,
  );
  const assistant = resolveCurrentAttemptAssistant(state);
  let textToolCall: ReturnType<typeof classifyPlainTextToolCall>;
  if (
    state.terminal.kind === "ok" &&
    assistant?.stopReason === "stop" &&
    !assistant.content.some(isRunnerToolCallBlock)
  ) {
    const { liveAllowedToolNames, capabilityToolNames } =
      input.prepared.toolCatalog.toolSearchRunPlan;
    const allowedToolNames = new Set([...liveAllowedToolNames, ...capabilityToolNames]);
    const classify = (text: string) =>
      classifyPlainTextToolCall(text, allowedToolNames, (name) =>
        resolveToolCallName(name, allowedToolNames, undefined, true),
      );
    const sourceText = extractAssistantTranscriptSourceText(assistant) ?? "";
    const renderedText =
      assistant === terminalAssistant
        ? closingReply.text
        : prepareTerminalAssistantReply(assistant).text;
    const commentary = extractAssistantTextForPhase(assistant, { phase: "commentary" });
    const renderedSource = commentary ? `${commentary}\n${renderedText}` : renderedText;
    textToolCall =
      classify(sourceText) ??
      (renderedSource !== sourceText ? classify(renderedSource) : undefined);
    if (!textToolCall && allowedToolNames.size > 0) {
      const inlineStart = sourceText.lastIndexOf("<function=");
      const inlineTail = sourceText.slice(Math.max(inlineStart, 0));
      const inlineOpen = inlineTail.replace(/<\/function>\s*(?:<\/tool_calls?>\s*)?$/i, "");
      const inlineCall =
        /^<function=([^<>\s]+)>\s*(<parameter=(?![\s\S]*<\/function>)[\s\S]*)?$/.exec(inlineOpen);
      const name =
        input.preparedStreamRuntime.lastReplyScrubbedEndingToolName?.() ??
        (inlineCall !== null &&
        (inlineCall[2] !== undefined ||
          inlineOpen !== inlineTail ||
          /<tool_calls?>\s*$/i.test(sourceText.slice(0, inlineStart))) &&
        !isInsideCode(inlineStart, findCodeRegions(sourceText))
          ? inlineCall[1]
          : undefined) ??
        findQuotingTextToolCallName(sourceText, (candidate) =>
          Boolean(resolveToolCallName(candidate, allowedToolNames, undefined, true)),
        );
      const tagged = sourceText.trim();
      const taggedCall =
        (tagged.endsWith("</tool_call>") ||
          !tagged.slice(tagged.lastIndexOf("<tool_call>")).includes("</tool_call>")) &&
        /^<tool_call>\s*\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"arguments"\s*:/.exec(tagged);
      const allowed = resolveToolCallName(
        name ?? (taggedCall ? taggedCall[1]! : ""),
        allowedToolNames,
        undefined,
        true,
      );
      if (allowed) {
        textToolCall = { name: allowed };
      }
    }
  }
  const accessProgram = asOptionalRecord(
    sessionRuntime.transport.effectiveExtraParams.accessPrograms,
  )?.cyber;
  const result: EmbeddedRunAttemptWithReceiptEvidence = {
    cyberAccessProgramFallback: readAccessProgramFallback(
      sessionRuntime.transport.effectiveExtraParams,
    ),
    ...(accessProgram === "standard" ||
    accessProgram === "daybreak_blue" ||
    accessProgram === "daybreak_red"
      ? { cyberAccessProgram: accessProgram }
      : {}),
    ...(sessionRuntime.transport.ultrafastFallback
      ? { ultrafastFallback: sessionRuntime.transport.ultrafastFallback }
      : {}),
    ...(textToolCall ? { textToolCallAttempt: true, textToolCallName: textToolCall.name } : {}),
    ...state,
    ...evidence,
    ...(prompt.promptTimeoutOutcome ? { promptTimeoutOutcome: prompt.promptTimeoutOutcome } : {}),
    ...(attempt.inputAlreadyDelivered ? { inputAlreadyDelivered: true as const } : {}),
    preparedTerminalReply: keptReply,
    ...(finalPresentation ? { finalPresentation } : {}),
    sandboxRuntime: input.setup.sandboxRuntime,
    ...(settledTurnFinalizationContext ? { settledTurnFinalizationContext } : {}),
    replayMetadata,
    currentAttemptReplayMetadata,
    assistantTurns: subscription.getAssistantTurnCount(),
    setTerminalLifecycleMeta,
    bootstrapPromptWarningSignaturesSeen: bootstrapPromptWarning.warningSignaturesSeen,
    bootstrapPromptWarningSignature: bootstrapPromptWarning.signature,
    answerSegments: subscription.answerSegments,
    latestMcpAppChannelView: subscription.getLatestMcpAppChannelView(),
    latestMcpConnectAction: subscription.getLatestMcpConnectAction(),
    lastAssistantTextMessageIndex: subscription.getLastAssistantTextMessageIndex(),
    cloudCodeAssistFormatError: Boolean(
      state.lastAssistant?.errorMessage &&
      isCloudCodeAssistFormatError(state.lastAssistant.errorMessage),
    ),
    compactionCount: subscription.getCompactionCount(),
    compactionTokensAfter: subscription.getLastCompactionTokensAfter(),
    clientToolCalls,
    yieldDetected: state.yieldDetected || undefined,
  };
  const resultEvidence = { ...result, yieldDetected: state.yieldDetected };
  const { didSendViaMessagingTool: _coarseDelivery, ...terminalEvidence } = resultEvidence;
  const hasTerminalOutput = hasAttemptTerminalState(terminalEvidence);
  const pendingToolMediaPayloadCount =
    evidence.toolMediaUrls?.some((url) => url.trim().length > 0) ||
    evidence.toolAudioAsVoice === true
      ? 1
      : 0;
  const visibleBlockReplyCount = subscription.getVisibleBlockReplyCount();
  const synthesizedPayloadCount =
    visibleBlockReplyCount +
    pendingToolMediaPayloadCount +
    evidence.messagingToolSourceReplyPayloads.length;
  const emptyAssistantReplyIsSilent = shouldTreatEmptyAssistantReplyAsSilent({
    terminalReplyExpectation: resolveReplyExpectation(attempt),
    payloadCount: 0,
    aborted: terminal.aborted,
    timedOut: terminal.timedOut,
    attempt: resultEvidence,
  });
  const resultWithAutoDeliveryMedia =
    toolAutoDeliveryMediaUrls.length > 0
      ? markCoreTtsAttemptResult(
          result,
          toolAutoDeliveryMediaUrls,
          attempt.admittedRunContext.operationalRunInstance,
        )
      : result;
  return finalizeEmbeddedAttempt({
    result: resultWithAutoDeliveryMedia,
    trajectoryRecorder,
    deferredLifecycleOwner,
    synthesizedPayloadCount,
    emptyAssistantReplyIsSilent,
    hasTerminalOutput,
    silentExpected: attempt.silentExpected,
  });
}
