import { AgentHarnessProjectionSettlement } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessRuntimeUpdateRequiredError,
  classifyAgentHarnessTerminalOutcome,
  prepareAgentRunTerminalReply,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgentHarnessToolResultTelemetry } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { resolveCodexTtsProvenanceTransfer } from "openclaw/plugin-sdk/codex-mcp-projection";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import {
  attemptTerminal,
  type AttemptFailureSource,
  type EmbeddedRunAttemptResult,
} from "./attempt-terminal.js";
import { CodexAssistantProjection } from "./event-projector-assistant.js";
import { CodexAsyncDeliveryProjection } from "./event-projector-async-delivery.js";
import { CodexProjectionDiagnostics } from "./event-projector-diagnostics.js";
import { CodexEventProjection, emitCodexAgentEvent } from "./event-projector-events.js";
import { CodexGeneratedMediaProjection } from "./event-projector-media.js";
import { CodexNativeToolLifecycleProjector } from "./event-projector-native-tool-lifecycle.js";
import type { CodexAppServerEventProjectorOptions } from "./event-projector-options.js";
import { CodexReasoningProjection } from "./event-projector-reasoning.js";
import { buildCodexMessagesSnapshot } from "./event-projector-snapshot.js";
import { CodexToolProgressProjection } from "./event-projector-tool-progress.js";
import { CodexToolSearchEvidenceProjection } from "./event-projector-tool-search-evidence.js";
import { CodexToolTranscriptProjection } from "./event-projector-tool-transcript.js";
import { CodexUsageProjection } from "./event-projector-usage.js";
import { readCodexProviderRefusal, type CodexProviderRefusal } from "./event-projector-values.js";
import type { CodexTurn, JsonValue } from "./protocol.js";
import { CodexTranscriptCheckpoint } from "./transcript-checkpoint.js";
import { readMirroredAssistantText } from "./transcript-mirror-write.js";
import {
  attachCodexAssistantItemIds,
  takeCodexAssistantItemIds,
  attachCodexMirrorIdentity,
} from "./upstream-prompt-provenance.js";
import { resolveCodexPromptError } from "./usage-limit-error.js";

const TERMINAL_REPLY_SNAPSHOT_MAX_CHARS = 4_096;

export type CodexAppServerToolTelemetry = Partial<
  Omit<AgentHarnessToolResultTelemetry, "confirmedMediaDeliveries">
> &
  Pick<
    AgentHarnessToolResultTelemetry,
    | "didSendViaMessagingTool"
    | "messagingToolSentTexts"
    | "messagingToolSentMediaUrls"
    | "messagingToolSentTargets"
  > & {
    didDeliverSourceReplyViaMessageTool?: boolean;
    sourceReplyDelivered?: true;
    finalSourceReplyDelivered?: true;
    confirmedMediaDeliveries?: Readonly<
      AgentHarnessToolResultTelemetry["confirmedMediaDeliveries"]
    >;
  } & Pick<EmbeddedRunAttemptResult, "acceptedSessionSpawns">;

class CodexProjectionSettlement extends AgentHarnessProjectionSettlement<CodexRunAttemptParams> {
  terminalReceipt: CodexTurn | undefined;
  turnTainted = false;

  constructor(params: CodexRunAttemptParams, isActive: () => boolean) {
    super(params, isActive, { label: "codex app-server" });
  }

  get completedAnswer() {
    return this.projectCompletedAnswer(this.terminalReceipt);
  }

  projectCompletedAnswer(turn: CodexTurn | undefined) {
    const answer = turn?.items?.findLast(
      (item) =>
        item.type === "agentMessage" &&
        item.phase !== "commentary" &&
        item.delivery !== "async" &&
        item.text.trim().length > 0,
    );
    if (turn?.status !== "completed" || !answer) {
      return undefined;
    }
    const format = this.params.toolBindings?.knowledge_memory_import_report;
    const text: unknown = typeof format === "function" ? format(answer.text) : undefined;
    if (typeof text !== "string") {
      return { turn, answer };
    }
    const report = { ...answer, text };
    return {
      turn: { ...turn, items: turn.items.map((item) => (item === answer ? report : item)) },
      answer: report,
    };
  }
}

export abstract class CodexTurnProjection {
  readonly transcriptCheckpoint: CodexTranscriptCheckpoint;
  protected readonly asyncDeliveryProjection: CodexAsyncDeliveryProjection;
  protected readonly assistantProjection: CodexAssistantProjection;
  protected readonly reasoningProjection: CodexReasoningProjection;
  readonly settlement: CodexProjectionSettlement;
  protected readonly observedItemIds = new Set<string>();
  protected readonly activeItemIds = new Set<string>();
  protected readonly completedItemIds = new Set<string>();
  protected readonly activeCompactionItemIds = new Set<string>();
  protected readonly diagnostics: CodexProjectionDiagnostics;
  protected readonly generatedMediaProjection: CodexGeneratedMediaProjection;
  protected readonly eventProjection: CodexEventProjection;
  protected readonly nativeToolLifecycleProjector: CodexNativeToolLifecycleProjector;
  protected readonly toolProgressProjection: CodexToolProgressProjection;
  protected readonly toolSearchEvidenceProjection: CodexToolSearchEvidenceProjection | undefined;
  protected readonly toolTranscriptProjection: CodexToolTranscriptProjection;
  protected completedTurn: CodexTurn | undefined;
  protected readonly projectionController = new AbortController();
  settledTurnFailureFinalizationAllowed = false;
  protected promptError: unknown;
  private hostPromptErrorMessage: string | undefined;
  protected promptErrorSource: AttemptFailureSource | null = null;
  protected providerRefusal: CodexProviderRefusal | undefined;
  protected synthesizedMissingToolResultError: string | null = null;
  locallyReleasedCallId?: string;
  protected aborted = false;
  protected contextTokens: number | undefined;
  protected contextTokensSource: "runtime" | "runtime-configured" | "resolved" | undefined;
  protected readonly usageProjection = new CodexUsageProjection();
  protected completedCompactionCount = 0;

  readonly rawToolName = (callId: string) => this.toolTranscriptProjection.rawToolName(callId);

  prepareTerminalToolResultCheckpoint(
    toolTelemetry: CodexAppServerToolTelemetry,
    options?: { readRetainedNativeCommands?: () => ReadonlyMap<string, string> },
  ): void {
    const retainedCommands = new Map<string, string>();
    if (
      !this.aborted &&
      !this.options.runAbortSignal?.aborted &&
      this.completedTurn?.status === "completed" &&
      !this.promptError
    ) {
      const pending = this.nativeToolLifecycleProjector.pendingCommands();
      for (const [id, processId] of options?.readRetainedNativeCommands?.() ?? []) {
        if (pending.has(id) && (pending.get(id) === null || pending.get(id) === processId)) {
          retainedCommands.set(id, processId);
        }
      }
    }
    this.nativeToolLifecycleProjector.finalizeActive(undefined, retainedCommands);
    const finalSourceReplyDelivered = toolTelemetry.finalSourceReplyDelivered === true;
    const replies = finalSourceReplyDelivered ? [] : this.assistantProjection.collectReplies();
    const hasDeliverableAssistantOnCompletedTurn =
      this.completedTurn?.status === "completed" &&
      (finalSourceReplyDelivered ||
        replies.some(
          ({ text }) =>
            prepareAgentRunTerminalReply({ rawText: text }).terminalReply.disposition === "visible",
        ));
    const lastReply = replies.at(-1);
    const endedSilently =
      this.completedTurn?.status === "completed" &&
      lastReply !== undefined &&
      prepareAgentRunTerminalReply({ rawText: lastReply.text }).terminalReply.disposition ===
        "silent";
    const synthesized = this.toolTranscriptProjection.synthesizeMissingToolResults({
      locallyReleasedCallId: this.locallyReleasedCallId,
      synthesize:
        !this.completedTurn ||
        this.completedTurn.status !== "completed" ||
        this.assistantProjection.hasAssistantItemTextForSynthesis() ||
        finalSourceReplyDelivered,
      retainedCommands,
      terminalDisposition: this.aborted
        ? "tool_error"
        : hasDeliverableAssistantOnCompletedTurn || endedSilently
          ? "diagnostic_only"
          : "prompt_error",
    });
    if (synthesized) {
      this.synthesizedMissingToolResultError = synthesized;
      this.promptErrorSource ??= "prompt";
    }
  }

  constructor(
    protected readonly params: CodexRunAttemptParams,
    protected readonly threadId: string,
    protected readonly turnId: string,
    protected readonly options: CodexAppServerEventProjectorOptions = {},
  ) {
    this.settlement = new CodexProjectionSettlement(params, () => !this.projectionClosed);
    this.transcriptCheckpoint = new CodexTranscriptCheckpoint(params, threadId, turnId);
    this.asyncDeliveryProjection = new CodexAsyncDeliveryProjection(
      params,
      threadId,
      turnId,
      options,
    );
    this.contextTokens = options.initialContextTokens;
    this.contextTokensSource = options.initialContextTokens === undefined ? undefined : "resolved";
    this.diagnostics = new CodexProjectionDiagnostics(threadId, turnId, (data) =>
      emitCodexAgentEvent(this.params, { stream: "codex_app_server.diagnostic", data }),
    );
    this.nativeToolLifecycleProjector = new CodexNativeToolLifecycleProjector(
      params,
      threadId,
      turnId,
      {
        runAbortSignal: options.runAbortSignal,
      },
    );
    this.generatedMediaProjection = new CodexGeneratedMediaProjection(params.config, {
      remoteWorkspaceRoot: options.remoteWorkspaceRoot,
      readFile: options.readRemoteWorkspaceFile,
      requestTimeoutMs: options.remoteWorkspaceRequestTimeoutMs,
      signal: options.runAbortSignal
        ? AbortSignal.any([options.runAbortSignal, this.projectionController.signal])
        : this.projectionController.signal,
    });
    this.toolProgressProjection = new CodexToolProgressProjection(params, (event) =>
      this.emitAgentEvent(event),
    );
    this.toolTranscriptProjection = new CodexToolTranscriptProjection(
      params,
      threadId,
      turnId,
      this.toolProgressProjection,
      this.transcriptCheckpoint.nextTimestamp,
      {
        nativePostToolUseRelayEnabled: options.nativePostToolUseRelayEnabled,
        prepareNativeMcpAppResultDetails: options.prepareNativeMcpAppResultDetails,
        trajectoryRecorder: options.trajectoryRecorder,
        checkpointMessage: this.transcriptCheckpoint.enqueue,
      },
    );
    this.toolSearchEvidenceProjection =
      options.trajectoryRecorder && process.env.OPENCLAW_BUILD_PRIVATE_QA === "1"
        ? new CodexToolSearchEvidenceProjection(options.trajectoryRecorder, threadId, turnId)
        : undefined;
    this.eventProjection = new CodexEventProjection(
      params.provider,
      threadId,
      turnId,
      (event) => this.emitAgentEvent(event),
      this.toolProgressProjection,
      this.toolTranscriptProjection,
      options.onNativeToolResultRecorded,
    );
    this.assistantProjection = new CodexAssistantProjection(
      this.settlement.params,
      (event, clearedOccurrenceId) => {
        if (!options.hasDeliveredFinalSourceReply?.()) {
          this.emitAgentEvent(event, clearedOccurrenceId);
        }
      },
      (text) => this.toolProgressProjection.matchesEcho(text),
      this.transcriptCheckpoint.nextTimestamp,
      this.transcriptCheckpoint.enqueueCommentary,
      options.hasDeliveredFinalSourceReply,
    );
    this.reasoningProjection = new CodexReasoningProjection(
      this.settlement.params,
      (event) => this.emitAgentEvent(event),
      {
        turnId,
        nextTimestamp: this.transcriptCheckpoint.nextTimestamp,
        checkpointMessage: this.transcriptCheckpoint.enqueue,
        onNativePlanUpdate: options.onNativePlanUpdate,
      },
    );
  }

  private answersHidden = false;

  saveAnswers(steering = false, later?: ReadonlySet<string>): void {
    for (const { itemId, message, release, draft } of this.assistantProjection.takeUnsavedMessages(
      steering,
      later,
    )) {
      const preview = this.settlement.params.prepareAssistantTranscriptMessage?.(
        { ...message, stopReason: "stop", endTurn: false },
        readMirroredAssistantText(message),
      );
      this.answersHidden ||= Boolean(preview && Reflect.get(preview, "display") === false);
      if (!steering && this.answersHidden) {
        release();
        continue;
      }
      const identity = `${this.turnId}:assistant:${itemId}`;
      const row = attachCodexMirrorIdentity(message, identity);
      this.transcriptCheckpoint.enqueue({
        read: () => row,
        saved: () => {
          if (this.transcriptCheckpoint.omittedMirrorIdentities.has(identity)) {
            release(true);
          } else {
            takeCodexAssistantItemIds(message);
          }
        },
        refused: draft ? release : undefined,
      });
    }
  }

  acceptSteer(): void {
    this.assistantProjection.acceptSteer();
  }

  protected get projectionClosed(): boolean {
    return this.projectionController.signal.aborted;
  }

  buildResult(
    toolTelemetry: CodexAppServerToolTelemetry,
    options?: {
      yieldDetected?: boolean;
      steeringMessages?: readonly AgentMessage[];
      readRetainedNativeCommands?: () => ReadonlyMap<string, string>;
    },
  ): EmbeddedRunAttemptResult & { terminalTurnId: string } {
    this.eventProjection.flushPendingGuardianWarning();
    this.prepareTerminalToolResultCheckpoint(toolTelemetry, options);
    const {
      params: runParams,
      turnId,
      completedTurn,
      aborted,
      contextTokens,
      contextTokensSource,
      completedCompactionCount,
      synthesizedMissingToolResultError,
      promptError: initialPromptError,
      promptErrorSource: initialPromptErrorSource,
      providerRefusal,
    } = this;
    const upstreamUserText = this.options.upstreamUserText;
    const turnTainted = this.settlement.turnTainted;
    const observedItemCount = new Set([...this.observedItemIds, ...this.completedItemIds]).size;
    const activeItemCount = this.activeItemIds.size;
    const completedItemCount = this.completedItemIds.size;
    const guardianReviewCount = this.eventProjection.guardianReviewCount;
    const yieldDetected = options?.yieldDetected;
    const replies = toolTelemetry.finalSourceReplyDelivered
      ? []
      : this.assistantProjection.collectReplies();
    const preparedReplies = replies.map(({ text }) =>
      prepareAgentRunTerminalReply({ rawText: text }),
    );
    const visibleReplies = preparedReplies.filter(
      (reply) => reply.terminalReply.disposition === "visible",
    );
    const assistantTexts = visibleReplies.map((reply) => reply.text);
    const terminalText = assistantTexts.join("\n\n");
    const terminalSnapshotText = preparedReplies
      .flatMap(({ terminalReply }) =>
        terminalReply.disposition === "visible" ? terminalReply.text : [],
      )
      .join("\n\n");
    const aggregateTruncated = terminalSnapshotText.length > TERMINAL_REPLY_SNAPSHOT_MAX_CHARS;
    const preparedTerminalReply = visibleReplies.length
      ? {
          text: terminalText,
          terminalReply: {
            disposition: "visible" as const,
            text: aggregateTruncated
              ? `${truncateUtf16Safe(
                  terminalSnapshotText,
                  TERMINAL_REPLY_SNAPSHOT_MAX_CHARS - 1,
                ).trimEnd()}…`
              : terminalSnapshotText,
          },
        }
      : (preparedReplies.at(-1) ?? prepareAgentRunTerminalReply({}));
    const transcriptReplies = visibleReplies.length
      ? replies.filter(
          (_, index) => preparedReplies[index]?.terminalReply.disposition === "visible",
        )
      : replies;
    const unsavedTexts = transcriptReplies.flatMap(({ unsaved }) =>
      unsaved.trim() ? [unsaved] : [],
    );
    const asyncMessages = this.assistantProjection.collectAsyncMessages();
    const commentaryMessages = this.assistantProjection.collectCommentaryMessages();
    const reasoningText = this.reasoningProjection.reasoningText();
    const planText = this.reasoningProjection.planText();
    const usage = this.usageProjection.usage;
    const projectedUsage =
      aborted && usage ? { ...usage, contextUsage: { state: "unavailable" } as const } : usage;
    const storedMissingToolResultError = synthesizedMissingToolResultError;
    const promptErrorSource = initialPromptErrorSource;
    const assistantMessageOptions = {
      tokenUsage: projectedUsage,
      aborted,
      promptError: initialPromptError,
      providerRefusal,
    };
    const lastAssistant = providerRefusal
      ? this.assistantProjection.createAssistantMessage("", assistantMessageOptions)
      : transcriptReplies.length || (yieldDetected && projectedUsage?.total !== undefined)
        ? this.assistantProjection.createAssistantMessage(
            transcriptReplies.map(({ text }) => text).join("\n\n"),
            assistantMessageOptions,
          )
        : undefined;
    let currentAttemptAssistant = toolTelemetry.finalSourceReplyDelivered
      ? undefined
      : providerRefusal
        ? lastAssistant
        : this.assistantProjection.createCurrentAttemptAssistantMessage(assistantMessageOptions);
    if (
      toolTelemetry.messagingToolSourceReplyPayloads?.some(
        (reply) => reply.toolAuthoredForTurnId === turnId,
      )
    ) {
      currentAttemptAssistant ??= this.assistantProjection.createAssistantMessage(
        "",
        assistantMessageOptions,
      );
      currentAttemptAssistant = { ...currentAttemptAssistant, turnId };
      if (lastAssistant) {
        lastAssistant.turnId = turnId;
      }
    }
    const messagesSnapshot = buildCodexMessagesSnapshot({
      runParams,
      turnId,
      upstreamUserText,
      reasoningMessages: this.reasoningProjection.collectMessages(),
      asyncMessages,
      commentaryMessages,
      assistantMessages: this.assistantProjection.savedMessages,
      toolMessages: this.toolTranscriptProjection.transcriptMessages,
      steeringMessages: options?.steeringMessages,
      lastAssistant: lastAssistant
        ? attachCodexAssistantItemIds(
            providerRefusal || !transcriptReplies.length
              ? lastAssistant
              : unsavedTexts.length
                ? Object.assign({}, lastAssistant, {
                    content: [{ type: "text" as const, text: unsavedTexts.join("\n\n") }],
                  })
                : Object.assign({}, lastAssistant, {
                    openclawDisplayContent: [],
                    excludeFromContext: true,
                  }),
            this.assistantProjection.collectTerminalAssistantItemIds(),
          )
        : undefined,
      turnTainted,
    });
    const turnFailed = completedTurn?.status === "failed";
    const promptError = providerRefusal
      ? null
      : (initialPromptError ??
        storedMissingToolResultError ??
        (turnFailed ? (completedTurn?.error?.message ?? "codex app-server turn failed") : null));
    const agentHarnessResultClassification = providerRefusal
      ? undefined
      : classifyAgentHarnessTerminalOutcome({
          assistantTexts,
          reasoningText,
          planText,
          promptError,
          turnCompleted: Boolean(completedTurn),
        });
    const toolMetas = this.toolProgressProjection.toolMetas;
    const hadPotentialSideEffects =
      toolTelemetry.didSendViaMessagingTool ||
      Boolean(toolTelemetry.successfulCronAdds || toolTelemetry.acceptedSessionSpawns?.length) ||
      this.generatedMediaProjection.hasGeneratedMedia() ||
      this.toolProgressProjection.hasPotentialSideEffects;
    const mediaDelivery = this.generatedMediaProjection.projectDelivery(toolTelemetry);
    const sentMediaUrls = new Set(
      mediaDelivery.messagingToolSentMediaUrls.map((url) => url.trim()),
    );
    const toolAutoDeliveryMediaUrls = toolTelemetry.toolAutoDeliveryMediaUrls?.filter(
      (url) => !sentMediaUrls.has(url.trim()),
    );
    const result = {
      terminal: attemptTerminal.normalize({
        aborted,
        promptError,
        promptErrorSource: promptError ? promptErrorSource || "prompt" : null,
      }),
      sessionIdUsed: runParams.sessionId,
      terminalTurnId: turnId,
      ...(agentHarnessResultClassification ? { agentHarnessResultClassification } : {}),
      bootstrapPromptWarningSignaturesSeen: runParams.bootstrapPromptWarningSignaturesSeen,
      bootstrapPromptWarningSignature: runParams.bootstrapPromptWarningSignature,
      ...(this.usageProjection.modelIterations > 0
        ? { modelIterations: this.usageProjection.modelIterations }
        : {}),
      messagesSnapshot,
      assistantTexts,
      preparedTerminalReply,
      toolMetas,
      lastAssistant,
      currentAttemptAssistant,
      ...(this.toolProgressProjection.lastToolError
        ? { lastToolError: this.toolProgressProjection.lastToolError }
        : {}),
      didSendViaMessagingTool: toolTelemetry.didSendViaMessagingTool,
      didDeliverSourceReplyViaMessageTool:
        toolTelemetry.didDeliverSourceReplyViaMessageTool === true,
      sourceReplyDelivered: toolTelemetry.sourceReplyDelivered,
      messagingToolSentTexts: toolTelemetry.messagingToolSentTexts,
      ...mediaDelivery,
      messagingToolSourceReplyPayloads: toolTelemetry.messagingToolSourceReplyPayloads ?? [],
      toolAudioAsVoice: toolTelemetry.toolAudioAsVoice,
      successfulCronAdds: toolTelemetry.successfulCronAdds,
      acceptedSessionSpawns: toolTelemetry.acceptedSessionSpawns,
      ...(toolTelemetry.latestMcpConnectAction
        ? { latestMcpConnectAction: toolTelemetry.latestMcpConnectAction }
        : {}),
      cloudCodeAssistFormatError: false,
      contextTokens,
      contextTokensSource,
      attemptUsage: projectedUsage,
      ...(completedCompactionCount > 0 ? { compactionCount: completedCompactionCount } : {}),
      replayMetadata: {
        hadPotentialSideEffects,
        replaySafe: !hadPotentialSideEffects,
      },
      itemLifecycle: {
        startedCount: observedItemCount,
        completedCount: completedItemCount,
        activeCount: activeItemCount,
      },
      yieldDetected: yieldDetected || false,
      didSendDeterministicApprovalPrompt: guardianReviewCount > 0 ? false : undefined,
    };
    const transferTtsProvenance = resolveCodexTtsProvenanceTransfer(runParams.hostCapabilities);
    for (const toolResult of toolTelemetry.coreTtsToolResults ?? []) {
      transferTtsProvenance?.(toolResult, result, toolAutoDeliveryMediaUrls ?? []);
    }
    this.diagnostics.recordNoAnswer(
      runParams.runId,
      result,
      completedTurn,
      toolTelemetry.finalSourceReplyDelivered === true,
    );
    return result;
  }

  protected recordTerminalFailure(params: {
    message: string | undefined;
    codexErrorInfo: JsonValue | null | undefined;
    misalignment?: unknown;
    nativeThreadId?: string;
    nativeTurnId?: string;
    rateLimits: JsonValue | undefined;
    fallbackMessage: string;
    promptErrorSource: AttemptFailureSource;
  }): void {
    const refusal = readCodexProviderRefusal(params.message, params.codexErrorInfo, params);
    if (
      !this.providerRefusal ||
      (refusal?.category === "misalignment" &&
        this.providerRefusal.category === "misalignment" &&
        params.misalignment != null)
    ) {
      this.providerRefusal = refusal;
    }
    if (this.providerRefusal) {
      if (this.promptError instanceof AgentHarnessModelRequestPolicyError) {
        this.promptError = undefined;
        this.promptErrorSource = null;
        this.hostPromptErrorMessage = undefined;
      }
      return;
    }
    if (
      (this.promptError instanceof AgentHarnessModelRequestPolicyError ||
        this.promptError instanceof AgentHarnessRuntimeUpdateRequiredError) &&
      params.codexErrorInfo == null &&
      (!params.message || params.message === this.hostPromptErrorMessage)
    ) {
      return;
    }
    this.promptError =
      resolveCodexPromptError(
        {
          message: params.message,
          codexErrorInfo: params.codexErrorInfo,
          rateLimits: params.rateLimits,
        },
        { model: this.params.modelId, ...this.options.codexRuntime },
      ) ?? params.fallbackMessage;
    this.hostPromptErrorMessage =
      this.promptError instanceof AgentHarnessModelRequestPolicyError ||
      this.promptError instanceof AgentHarnessRuntimeUpdateRequiredError
        ? params.message
        : undefined;
    this.promptErrorSource = params.promptErrorSource;
  }

  protected emitAgentEvent(
    event: Parameters<NonNullable<CodexRunAttemptParams["onAgentEvent"]>>[0],
    clearedOccurrenceId?: string,
  ): void {
    if (!this.projectionClosed) {
      emitCodexAgentEvent(this.params, event, clearedOccurrenceId);
    }
  }
}
