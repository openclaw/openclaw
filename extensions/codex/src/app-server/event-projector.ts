import {
  runAgentHarnessAfterCompactionHook,
  runAgentHarnessBeforeCompactionHook,
  projectProgressCardChannelUpdate,
  type AgentMessage,
  type AgentHarnessUserInputQuestion,
  type BeforeToolCallFailureDisposition,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { persistCodexContextCompactionActivity } from "./context-compaction-activity.js";
import {
  matchesCodexSnapshotTurn,
  shouldClearTerminalPresentationForNativeItem,
} from "./event-projector-items.js";
import { CodexTurnProjection, type CodexAppServerToolTelemetry } from "./event-projector-result.js";
import { buildCodexSteeringMessagesSnapshot } from "./event-projector-snapshot.js";
import type { CodexToolProgressProjection } from "./event-projector-tool-progress.js";
import {
  extractRawResponseItemText,
  readCodexErrorNotificationMessage,
  readItem,
} from "./event-projector-values.js";
import type { CodexNativePreToolUseFailure } from "./native-hook-relay.js";
import { CODEX_APP_SERVER_OPT_OUT_NOTIFICATION_METHODS } from "./notification-policy.js";
import type { CodexApprovalKind } from "./plugin-approval-roundtrip.js";
import {
  isJsonObject,
  type CodexPreparedServerNotification,
  type CodexThreadItem,
  type CodexTurn,
  type JsonObject,
  type JsonValue,
} from "./protocol.js";
import { asCodexToolArguments } from "./tool-progress-normalization.js";

const optedOutNotificationMethods = new Set<string>(CODEX_APP_SERVER_OPT_OUT_NOTIFICATION_METHODS);

const RAW_TOOL_ITEM_PHASE: Record<string, "started" | "completed"> = {
  function_call: "started",
  custom_tool_call: "started",
  local_shell_call: "started",
  tool_search_call: "started",
  function_call_output: "completed",
  custom_tool_call_output: "completed",
  tool_search_output: "completed",
};

export class CodexAppServerEventProjector extends CodexTurnProjection {
  private readonly compactionProgress = new Map<string, "open" | "closed">();

  getCompletedTurnStatus(): CodexTurn["status"] | undefined {
    return this.completedTurn?.status;
  }

  getPendingNativeCommands(): ReadonlyMap<string, string | null> {
    return !this.projectionClosed &&
      !this.aborted &&
      !this.options.runAbortSignal?.aborted &&
      this.completedTurn?.status === "completed" &&
      !this.promptError
      ? this.nativeToolLifecycleProjector.pendingCommands()
      : new Map();
  }

  /** Native completion owns the answer independently of unfinished host projection. */
  recoverCompletedAnswer(
    toolTelemetry: CodexAppServerToolTelemetry,
    options?: { readRetainedNativeCommands?: () => ReadonlyMap<string, string> },
  ): boolean {
    const completed = this.settlement.completedAnswer;
    if (!completed || this.aborted || this.promptError) {
      return false;
    }
    this.completedTurn = completed.turn;
    this.assistantProjection.recordItemCompleted(completed.answer);
    this.assistantProjection.finalizeAnswerCandidate(completed.turn);
    // Settlement expiry abandons blocked checkpoint writes. Materialize any
    // missing native result first so the final transcript mirror retains the
    // unknown outcome instead of presenting the recovered answer as clean.
    this.prepareTerminalToolResultCheckpoint(toolTelemetry, options);
    // Retire accepted writes before the enriched final enters the same mirror owner.
    this.closeCompactionProgress();
    this.projectionController.abort();
    this.transcriptCheckpoint.abandon();
    return true;
  }

  getActiveMcpToolCall(serverName: string) {
    if (this.projectionClosed || this.aborted) {
      return undefined;
    }
    return this.nativeToolLifecycleProjector.getActiveMcpToolCall(serverName);
  }

  recordMcpToolCallReceipt(notification: CodexPreparedServerNotification): void {
    if (!this.projectionClosed) {
      this.nativeToolLifecycleProjector.recordMcpToolCallReceipt(notification);
    }
  }

  buildSteeringTranscriptPrefix(): AgentMessage[] {
    return buildCodexSteeringMessagesSnapshot({
      runParams: this.params,
      turnId: this.turnId,
      upstreamUserText: this.options.upstreamUserText,
      completedItemIds: this.completedItemIds,
      reasoningMessages: this.reasoningProjection.collectMessages(true),
      assistantProjection: this.assistantProjection,
      toolMessages: this.toolTranscriptProjection.transcriptMessages,
    });
  }

  markSteeringTranscriptMessagePersisted(mirrorIdentity: string): void {
    const prefix = `${this.turnId}:assistant:`;
    if (mirrorIdentity.startsWith(prefix)) {
      this.assistantProjection.markSteeringMessagePersisted(mirrorIdentity.slice(prefix.length));
    }
  }

  /** Fence delayed projections before the turn's final snapshot leaves its owner. */
  closeProjection(): Promise<void> {
    this.closeCompactionProgress();
    this.projectionController.abort();
    return this.settlement.project("transcript/checkpoint", () =>
      this.transcriptCheckpoint.flush(true),
    );
  }

  /** Resolves the shared model-order position for a native tool item. */
  recordNativeToolOutcome(item: CodexThreadItem | undefined): void {
    this.nativeToolLifecycleProjector.recordNativeToolOutcome(item);
  }

  recordNativeToolApprovalFailure(
    toolCallId: string,
    disposition: Exclude<BeforeToolCallFailureDisposition, "blocked">,
    approvalKind?: CodexApprovalKind,
  ): void {
    this.nativeToolLifecycleProjector.recordApprovalFailureDisposition(toolCallId, disposition);
    if (disposition === "timed_out" && approvalKind) {
      this.toolProgressProjection.approvalTimeoutKinds.set(toolCallId, approvalKind);
    }
  }

  recordNativeToolPreToolUseFailure(failure: CodexNativePreToolUseFailure): void {
    this.nativeToolLifecycleProjector.recordPreToolUseFailure(failure);
  }

  async handleNotification(notification: CodexPreparedServerNotification): Promise<void> {
    if (this.projectionClosed || !isJsonObject(notification.params)) {
      return;
    }
    const params = notification.params;
    if (notification.method === "hook/started" || notification.method === "hook/completed") {
      if (!this.isHookNotificationForCurrentThread(params)) {
        return;
      }
    } else if (
      notification.method === "guardianWarning" ||
      notification.method === "warning" ||
      notification.method === "configWarning"
    ) {
      // Codex warnings are process- or thread-scoped and never carry a turn id.
      const warningThreadId = notification.threadId;
      if (
        (notification.method === "guardianWarning" && warningThreadId !== this.threadId) ||
        (warningThreadId && warningThreadId !== this.threadId)
      ) {
        return;
      }
    } else if (notification.threadId !== this.threadId || notification.turnId !== this.turnId) {
      return;
    }
    if (
      notification.method !== "guardianWarning" &&
      notification.method !== "item/autoApprovalReview/started" &&
      notification.method !== "item/autoApprovalReview/completed"
    ) {
      this.eventProjection.flushPendingGuardianWarning();
    }
    this.diagnostics.recordNotification(notification, params);
    this.nativeToolLifecycleProjector.handleNotification(notification);
    this.assistantProjection.handleNotification(notification.method, params);

    switch (notification.method) {
      case "item/agentMessage/delta":
        if (readString(params, "delta")) {
          this.eventProjection.markSafetyBufferingAssistantStarted();
        }
        await this.assistantProjection.handleAssistantDelta(params);
        break;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        await this.reasoningProjection.handleReasoningDelta(notification.method, params);
        break;
      case "item/plan/delta":
        this.reasoningProjection.handlePlanDelta(params);
        break;
      case "turn/plan/updated":
        await this.reasoningProjection.handleTurnPlanUpdated(params);
        break;
      case "item/started":
        await this.handleItemStarted(params);
        break;
      case "item/completed":
        await this.handleItemCompleted(params);
        break;
      case "item/commandExecution/outputDelta":
        this.toolProgressProjection.handleOutputDelta(params, "bash");
        break;
      case "item/autoApprovalReview/started":
      case "item/autoApprovalReview/completed":
        this.eventProjection.handleGuardianReview(notification.method, params);
        break;
      case "autoApprovalReview/strictReviewRequired":
        this.eventProjection.handleStrictReviewRequired(params);
        break;
      case "guardianWarning":
        this.eventProjection.handleGuardianWarning(params);
        break;
      case "warning":
      case "configWarning":
        this.eventProjection.handleWarning(params);
        break;
      case "hook/started":
      case "hook/completed":
        this.eventProjection.handleHook(notification.method, params);
        break;
      case "thread/tokenUsage/updated": {
        const data = this.usageProjection.recordThread(params);
        if (data.modelContextWindow !== undefined) {
          this.contextTokens = data.modelContextWindow;
          // Retain an authored cap so its removal cannot make a constrained
          // native window look like an uncapped runtime observation.
          this.contextTokensSource =
            this.params.authoredContextTokenCap === undefined ? "runtime" : "runtime-configured";
        }
        if (Object.keys(data).length > 0) {
          this.emitAgentEvent({ stream: "usage", data });
        }
        break;
      }
      case "turn/completed":
        await this.handleTurnCompleted(notification.completedTurn);
        break;
      case "rawResponse/completed": {
        const response = this.usageProjection.record(
          params,
          this.params.hostCapabilities.reportOutputTokens,
        );
        if (response) {
          this.options.onResponseObserved?.(response);
        }
        break;
      }
      case "rawResponseItem/completed":
        await this.handleRawResponseItemCompleted(params);
        break;
      case "model/rerouted":
        this.eventProjection.handleModelRerouted(params);
        break;
      case "model/safetyBuffering/updated":
        this.eventProjection.handleSafetyBuffering(params);
        break;
      case "error": {
        this.usageProjection.invalidateContext();
        if (params.willRetry === true) {
          this.eventProjection.handleRetry(params);
          break;
        }
        const codexErrorInfo = isJsonObject(params.error) ? params.error.codexErrorInfo : undefined;
        this.eventProjection.handleCyberPolicyError(codexErrorInfo, this.params.modelId);
        const compactionFailure = codexErrorInfo === "other" && this.isCompacting();
        this.settledTurnFailureFinalizationAllowed =
          codexErrorInfo === "serverOverloaded" || compactionFailure;
        this.recordTerminalFailure({
          message: readCodexErrorNotificationMessage(params),
          codexErrorInfo,
          misalignment: isJsonObject(params.error) ? params.error.misalignment : undefined,
          nativeThreadId: this.threadId,
          nativeTurnId: this.turnId,
          rateLimits: this.options.readRecentRateLimits?.(),
          fallbackMessage: "codex app-server error",
          promptErrorSource: compactionFailure ? "compaction" : "prompt",
        });
        break;
      }
      case "turn/started":
      case "item/reasoning/summaryPartAdded":
      case "item/commandExecution/terminalInteraction":
      case "item/fileChange/patchUpdated":
      case "item/mcpToolCall/progress":
      case "model/verification":
      case "turn/moderationMetadata":
        break;
      default:
        if (!optedOutNotificationMethods.has(notification.method)) {
          this.diagnostics.warnUnknownEvent(notification, params);
        }
        break;
    }
    if (
      !this.projectionClosed &&
      ["item/started", "item/completed", "rawResponseItem/completed"].includes(notification.method)
    ) {
      await this.settlement.project("transcript/checkpoint", () =>
        this.transcriptCheckpoint.flush(),
      );
    }
  }

  recordUserInputResponse(params: {
    itemId: string;
    questions: readonly AgentHarnessUserInputQuestion[];
    response: JsonValue;
  }): void {
    if (this.projectionClosed) {
      return;
    }
    // The bridge supplies the validated native request and the exact response it returns.
    this.toolTranscriptProjection.recordToolCall({
      id: params.itemId,
      name: "request_user_input",
      arguments: { questions: params.questions },
    });
    this.toolTranscriptProjection.recordToolResult({
      id: params.itemId,
      name: "request_user_input",
      // Continuation elides call arguments; retain ordinary question context with its response.
      text: JSON.stringify({ response: params.response, request: { questions: params.questions } }),
      isError: false,
    });
  }

  recordDynamicToolCall(params: {
    callId: string;
    namespace?: string | null;
    tool: string;
    arguments?: JsonValue;
    hideFromChannelProgress?: boolean;
  }): void {
    this.toolSearchEvidenceProjection?.recordDynamicToolCall(params);
    this.toolTranscriptProjection.recordToolCall({
      id: params.callId,
      name: params.tool,
      arguments: asCodexToolArguments(params.arguments),
      hideFromChannelProgress: params.hideFromChannelProgress,
    });
  }

  /** Projects a successful OpenClaw progress_card call through the native plan stream. */
  async recordDynamicProgressCardUpdate(params: unknown): Promise<void> {
    const update = projectProgressCardChannelUpdate(params);
    if (update) {
      const projected: JsonObject = {
        plan: update.steps,
        ...(update.explanation ? { explanation: update.explanation } : {}),
        ...(update.explanationFormat ? { explanationFormat: update.explanationFormat } : {}),
      };
      await this.reasoningProjection.handleTurnPlanUpdated(projected, "openclaw");
    }
  }

  recordDynamicToolResult(
    params: Parameters<CodexToolProgressProjection["recordDynamicToolResult"]>[0],
  ): void {
    this.toolSearchEvidenceProjection?.recordDynamicToolResult(params);
    this.toolProgressProjection.recordDynamicToolResult(params);
    const source =
      this.options.resolveDynamicToolResultContentSource?.(params.tool) ??
      params.resultContentSource;
    this.toolTranscriptProjection.recordDynamicToolResult(params, source);
  }

  markTimedOut(): void {
    this.aborted = true;
    this.promptError = "codex app-server attempt timed out";
    this.promptErrorSource = "prompt";
  }

  markAborted(): void {
    this.aborted = true;
    this.usageProjection.invalidateContext();
  }

  isCompacting(): boolean {
    return this.activeCompactionItemIds.size > 0;
  }

  private finishCompactionProgress(itemId: string, completed: boolean): void {
    if (this.compactionProgress.get(itemId) === "closed") {
      return;
    }
    this.compactionProgress.set(itemId, "closed");
    this.eventProjection.emitCompactionEnd(itemId, completed);
  }

  private closeCompactionProgress(): void {
    for (const itemId of this.activeCompactionItemIds) {
      this.activeItemIds.delete(itemId);
    }
    this.activeCompactionItemIds.clear();
    for (const [itemId, progress] of this.compactionProgress) {
      if (progress === "open") {
        this.finishCompactionProgress(itemId, this.completedItemIds.has(itemId));
      }
    }
  }

  private isCompactionProjectionActive(): boolean {
    // History reads and hooks can settle after their projector closes or aborts.
    return !this.projectionClosed && !this.aborted && !this.options.runAbortSignal?.aborted;
  }

  private async handleItemStarted(params: JsonObject): Promise<void> {
    const item = readItem(params.item);
    await this.settlement.project("media_projection", () =>
      this.generatedMediaProjection.recordItemIdentity(item),
    );
    if (this.projectionClosed) {
      return;
    }
    if (item?.type === "agentMessage" && item.text) {
      this.eventProjection.markSafetyBufferingAssistantStarted();
    }
    const itemId = item?.id ?? readString(params, "itemId");
    if (itemId) {
      this.observedItemIds.add(itemId);
    }
    if (item?.type === "contextCompaction" && itemId) {
      if (
        this.completedTurn ||
        this.activeCompactionItemIds.has(itemId) ||
        this.completedItemIds.has(itemId) ||
        this.compactionProgress.has(itemId)
      ) {
        return;
      }
      this.activeCompactionItemIds.add(itemId);
      this.usageProjection.beginCompaction();
    }
    await this.reasoningProjection.recordItemStarted(item);
    await this.assistantProjection.recordItemStarted(item, itemId);
    if (
      this.projectionClosed ||
      (item?.type === "contextCompaction" && itemId && !this.activeCompactionItemIds.has(itemId))
    ) {
      return;
    }
    if (itemId) {
      this.activeItemIds.add(itemId);
    }
    this.recordNativeToolOutcome(item);
    if (item?.type === "contextCompaction" && itemId) {
      if (!this.isCompactionProjectionActive() || !this.activeCompactionItemIds.has(itemId)) {
        return;
      }
      const messages = await this.toolTranscriptProjection.readMirroredSessionMessages(
        this.options.runAbortSignal,
      );
      if (!this.isCompactionProjectionActive() || !this.activeCompactionItemIds.has(itemId)) {
        return;
      }
      await runAgentHarnessBeforeCompactionHook({
        sessionFile: this.params.sessionFile,
        messages,
        ctx: this.options.agentHookContext ?? {},
      });
      if (!this.isCompactionProjectionActive() || !this.activeCompactionItemIds.has(itemId)) {
        return;
      }
      this.compactionProgress.set(itemId, "open");
      this.emitAgentEvent({
        stream: "compaction",
        data: {
          phase: "start",
          backend: "codex-app-server",
          threadId: this.threadId,
          turnId: this.turnId,
          itemId,
        },
      });
    }
    this.toolProgressProjection.recordToolMeta(item);
    this.eventProjection.emitStandardItemEvent({ phase: "start", item });
    await this.eventProjection.emitNormalizedToolItemEvent({ phase: "start", item });
    if (this.projectionClosed) {
      return;
    }
    this.toolTranscriptProjection.recordNativeToolCall(item);
    this.toolProgressProjection.emitToolResultSummary(item);
    this.emitAgentEvent({
      stream: "codex_app_server.item",
      data: { phase: "started", itemId, type: item?.type },
    });
  }

  private async handleItemCompleted(params: JsonObject): Promise<void> {
    const item = readItem(params.item);
    const itemId = item?.id ?? readString(params, "itemId");
    if (item?.type === "contextCompaction" && itemId && this.completedItemIds.has(itemId)) {
      return;
    }
    if (item?.type === "agentMessage" && item.text) {
      this.eventProjection.markSafetyBufferingAssistantStarted();
    }
    this.diagnostics.warnUnknownItemStatus(item);
    this.recordNativeToolOutcome(item);
    this.nativeToolLifecycleProjector.clearTerminalPresentationForNativeItem(item);
    if (itemId) {
      this.observedItemIds.add(itemId);
      this.activeItemIds.delete(itemId);
      this.completedItemIds.add(itemId);
    }
    let tokensAfter: number | undefined;
    if (item?.type === "contextCompaction" && itemId) {
      // Native history is already installed; pending observers cannot undo completion.
      this.activeCompactionItemIds.delete(itemId);
      this.completedCompactionCount += 1;
      tokensAfter = this.usageProjection.completeCompaction();
    }
    if (!this.asyncDeliveryProjection.allows(item, true)) {
      return;
    }
    await this.recordCompletedItemContent(item, { itemId });
    if (this.projectionClosed) {
      return;
    }
    if (item?.type === "contextCompaction" && itemId) {
      if (!this.isCompactionProjectionActive()) {
        return;
      }
      await this.options.onContextCompacted?.();
      if (!this.isCompactionProjectionActive()) {
        return;
      }
      const messages = await this.toolTranscriptProjection.readMirroredSessionMessages(
        this.options.runAbortSignal,
      );
      if (!this.isCompactionProjectionActive()) {
        return;
      }
      await runAgentHarnessAfterCompactionHook({
        sessionFile: this.params.sessionFile,
        messages,
        compactedCount: -1,
        ctx: this.options.agentHookContext ?? {},
      });
      if (!this.isCompactionProjectionActive()) {
        return;
      }
      await persistCodexContextCompactionActivity({
        sessionTarget: this.params.sessionTarget,
        config: this.params.config,
        cwd: this.params.workspaceDir,
        runId: this.params.runId,
        provider: this.params.provider,
        model: this.params.modelId,
        tokensAfter,
        threadId: this.threadId,
        turnId: this.turnId,
        itemId,
        timestamp: this.transcriptCheckpoint.nextTimestamp(),
      });
      if (!this.isCompactionProjectionActive()) {
        return;
      }
      this.finishCompactionProgress(itemId, true);
    }
    this.toolProgressProjection.recordToolMeta(item);
    this.toolProgressProjection.rememberCommandAggregateOutputEcho(item);
    this.eventProjection.emitStandardItemEvent({ phase: "end", item });
    await this.eventProjection.emitNormalizedToolItemEvent({ phase: "result", item });
    if (this.projectionClosed) {
      return;
    }
    this.toolTranscriptProjection.recordNativeToolCall(item);
    const details = await this.toolTranscriptProjection.prepareNativeToolResultDetails(item);
    if (this.projectionClosed) {
      return;
    }
    this.toolTranscriptProjection.recordNativeToolResult(item, details);
    this.toolProgressProjection.emitToolResultSummary(item);
    this.toolProgressProjection.emitToolResultOutput(item);
    this.emitAgentEvent({
      stream: "codex_app_server.item",
      data: { phase: "completed", itemId, type: item?.type },
    });
  }

  private async handleTurnCompleted(receipt: CodexTurn | undefined): Promise<void> {
    if (!receipt || receipt.id !== this.turnId) {
      return;
    }
    const turn = this.settlement.projectCompletedAnswer(receipt)?.turn ?? receipt;
    this.completedTurn = turn;
    this.eventProjection.endSafetyBuffering();
    const compactionFailure =
      turn.status === "failed" &&
      (this.promptErrorSource === "compaction" ||
        (turn.error?.codexErrorInfo === "other" && this.isCompacting()));
    this.settledTurnFailureFinalizationAllowed =
      turn.status === "failed" &&
      (turn.error?.codexErrorInfo === "serverOverloaded" || compactionFailure);
    if (turn.status !== "completed") {
      this.usageProjection.invalidateContext();
    }
    if (turn.status === "failed") {
      const codexErrorInfo = turn.error?.codexErrorInfo as JsonValue | null | undefined;
      this.eventProjection.handleCyberPolicyError(codexErrorInfo, this.params.modelId);
      this.recordTerminalFailure({
        message: turn.error?.message,
        codexErrorInfo,
        misalignment: turn.error?.misalignment,
        nativeThreadId: this.threadId,
        nativeTurnId: this.turnId,
        rateLimits: this.options.readRecentRateLimits?.(),
        fallbackMessage: "codex app-server turn failed",
        promptErrorSource: compactionFailure ? "compaction" : "prompt",
      });
    }
    this.closeCompactionProgress();
    const turnItems = turn.items;
    // Upstream terminal summaries contain only the last assistant item. Keep
    // earlier unsettled deliveries at their producer instead of inferring them.
    const unsettledAsyncDeliveries = this.asyncDeliveryProjection.pending();
    // The final snapshot is authoritative when item notifications were omitted.
    // Only its last relevant tool may change the terminal presentation.
    const lastToolItem = turnItems.findLast(
      (item) =>
        matchesCodexSnapshotTurn(item, this.turnId) &&
        (item.type === "dynamicToolCall" || shouldClearTerminalPresentationForNativeItem(item)),
    );
    if (lastToolItem?.type !== "dynamicToolCall") {
      this.nativeToolLifecycleProjector.clearTerminalPresentationForNativeItem(lastToolItem);
    }
    for (const item of turnItems) {
      if (!this.asyncDeliveryProjection.allows(item)) {
        continue;
      }
      this.diagnostics.warnUnknownItemStatus(item);
      await this.recordCompletedItemContent(item);
      if (this.projectionClosed) {
        return;
      }
      this.toolProgressProjection.recordToolMeta(item);
      this.toolProgressProjection.rememberCommandAggregateOutputEcho(item);
      await this.eventProjection.emitSnapshotOnlyNativeToolProgress({
        item,
        activeItemIds: this.activeItemIds,
        completedItemIds: this.completedItemIds,
        isActive: () => !this.projectionClosed,
      });
      if (this.projectionClosed) {
        return;
      }
      this.toolTranscriptProjection.recordNativeToolCall(item);
      const details = await this.toolTranscriptProjection.prepareNativeToolResultDetails(item);
      if (this.projectionClosed) {
        return;
      }
      this.toolTranscriptProjection.recordNativeToolResult(item, details);
      this.toolTranscriptProjection.emitAfterToolCallObservation(item);
      this.toolProgressProjection.emitToolResultSummary(item);
      this.toolProgressProjection.emitToolResultOutput(item);
    }
    this.toolProgressProjection.approvalTimeoutKinds.clear();
    for (const delivery of unsettledAsyncDeliveries) {
      if (this.projectionClosed) {
        return;
      }
      await this.asyncDeliveryProjection.deliver(delivery);
    }
    if (this.projectionClosed) {
      return;
    }
    this.assistantProjection.finalizeAnswerCandidate(turn);
    await this.reasoningProjection.maybeEndReasoning();
  }

  private async recordCompletedItemContent(
    item: CodexThreadItem | undefined,
    notification?: { itemId: string | undefined },
  ): Promise<void> {
    // Codex deltas are best-effort and completed item text is authoritative (the
    // codex-rs TUI consolidates from it); without this a dropped final delta
    // leaves live and terminal chat text silently short.
    const streamed =
      item?.type === "agentMessage"
        ? this.assistantProjection.assistantTextByItem.get(item.id)
        : undefined;
    if (
      streamed &&
      typeof item?.text === "string" &&
      item.text.startsWith(streamed) &&
      (notification || item.text !== streamed)
    ) {
      await this.assistantProjection.handleAssistantDelta(
        {
          itemId: item.id,
          delta: item.text.slice(streamed.length),
        },
        true,
      );
    }
    const asyncMessage = this.assistantProjection.recordItemCompleted(
      item,
      notification && { ...notification, activeItemIds: this.activeItemIds },
    );
    if (asyncMessage) {
      await this.asyncDeliveryProjection.deliver(asyncMessage);
    }
    if (this.projectionClosed) {
      return;
    }
    await this.reasoningProjection.recordItem(item);
    await this.settlement.project("media_projection", () =>
      this.generatedMediaProjection.recordNative(item),
    );
  }

  private async handleRawResponseItemCompleted(params: JsonObject): Promise<void> {
    const item = isJsonObject(params.item) ? params.item : undefined;
    if (!item) {
      return;
    }
    const type = readString(item, "type");
    const phase =
      type && Object.hasOwn(RAW_TOOL_ITEM_PHASE, type) ? RAW_TOOL_ITEM_PHASE[type] : undefined;
    const itemId = readString(item, "call_id");
    if (phase && itemId) {
      // Raw receipts include outer code-mode calls that have no ThreadItem lifecycle.
      this.emitAgentEvent({
        stream: "codex_app_server.item",
        data: { phase, itemId, type },
      });
    }
    const text = item.role === "assistant" ? extractRawResponseItemText(item) : undefined;
    if (text) {
      this.eventProjection.markSafetyBufferingAssistantStarted();
    }
    this.toolSearchEvidenceProjection?.recordRawResponseItem(item);
    this.toolTranscriptProjection.recordRawNativeToolItem(item);
    // Project protocol state before media persistence yields. Notifications may overlap,
    // so delayed image I/O must not consume assistant-echo state from a newer item.
    this.assistantProjection.handleRawResponseItemCompleted(item, this.activeItemIds, text);
    await this.settlement.project("media_projection", () =>
      this.generatedMediaProjection.recordRaw(item),
    );
  }

  private isHookNotificationForCurrentThread(params: JsonObject): boolean {
    const threadId = readString(params, "threadId");
    const turnId = params.turnId;
    return threadId === this.threadId && (turnId === this.turnId || turnId === null);
  }
}
