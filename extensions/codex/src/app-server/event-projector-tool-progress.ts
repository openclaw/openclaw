import {
  NativeToolOutputAccumulator,
  formatNativeToolOutput,
  formatNativeToolSummary,
  MAX_TOOL_OUTPUT_DELTA_MESSAGES_PER_ITEM,
  TOOL_TRANSCRIPT_OUTPUT_MAX_CHARS,
  truncateNativeToolTranscriptText,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  inferToolMetaFromArgs,
  TOOL_PROGRESS_OUTPUT_MAX_CHARS,
  type ToolProgressDetailMode,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  readAsyncStartedTaskIds,
  type getInternalToolResultContentSource,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import {
  asNonArrayRecord,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import {
  auditNativeToolTerminalStatus,
  isMutatingNativeToolItem,
  isNonSuccessItemStatus,
  isSideEffectingNativeToolItem,
  itemName,
  itemStatus,
} from "./event-projector-items.js";
import {
  itemMeta,
  itemOutputText,
  itemToolArgs,
  itemToolError,
  isCommandBearingToolItem,
} from "./event-projector-tool-items.js";
import {
  collectDynamicToolContentText,
  TOOL_PROGRESS_ECHO_PREFIX_MIN_CHARS,
  TOOL_PROGRESS_ECHO_SIGNATURE_CAP,
  toolOutputRawEchoSignature,
} from "./event-projector-tool-output.js";
import { codexApprovalTimeoutText, type CodexApprovalKind } from "./plugin-approval-roundtrip.js";
import type {
  CodexDynamicToolCallOutputContentItem,
  CodexThreadItem,
  JsonObject,
} from "./protocol.js";
import {
  isCodexCommandBearingToolCall,
  resolveCodexToolProgressDetailMode,
  shouldEmitCodexToolSummary,
} from "./tool-progress-normalization.js";

const TRANSCRIPT_PROGRESS_SUPPRESSED_TOOL_NAMES = new Set([
  "message",
  "messages",
  "reply",
  "send",
  "reaction",
  "react",
  "typing",
]);

export function shouldEmitTranscriptToolProgress(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return Boolean(normalized && !TRANSCRIPT_PROGRESS_SUPPRESSED_TOOL_NAMES.has(normalized));
}

export type ToolTranscriptCallInput = {
  id: string;
  name: string;
  arguments?: unknown;
  hideFromChannelProgress?: boolean;
  codeModeWrapper?: "empty" | "with-output";
  codeModeWrapperOwnerId?: string;
  deferredGroupedCodeMode?: boolean;
  parentToolCallId?: string;
};

export type ToolTranscriptResultInput = {
  id: string;
  name: string;
  text?: string;
  isError: boolean;
  outcomeUnknown?: true;
  hideFromChannelProgress?: true;
  yieldedWhileRunning?: true;
  captureTruncated?: true;
  details?: unknown;
  resultContentSource?: ReturnType<typeof getInternalToolResultContentSource>;
  codeModeWrapper?: "empty" | "with-output";
  codeModeWrapperOwnerId?: string;
};

type ToolProgressRawSignature = { length: number; prefix: string };
type NativeToolStatus = ReturnType<typeof itemStatus>;
type ToolProgressEchoState = {
  displayTexts: string[];
  streamedDisplayText?: string;
  streamedRawSignature?: ToolProgressRawSignature;
  rawSignatures: ToolProgressRawSignature[];
};

export class CodexToolProgressProjection {
  private readonly echoesByItem = new Map<string, ToolProgressEchoState>();
  private readonly resultSummaryItemIds = new Set<string>();
  private readonly resultOutputItemIds = new Set<string>();
  private readonly transcriptProgressSuppressedIds = new Set<string>();
  private readonly resultOutputDeltaState = new Map<
    string,
    { chars: number; messages: number; truncated: boolean }
  >();
  private readonly output = new NativeToolOutputAccumulator("Codex");
  private readonly metas = new Map<string, EmbeddedRunAttemptResult["toolMetas"][number]>();
  private readonly sideEffectingNativeIds = new Set<string>();
  private hasDynamicSideEffects = false;
  private readonly transcriptProgressCallIds = new Set<string>();
  private readonly groupedWrapperIds = new Set<string>();
  private readonly deferredGroupedCodeModeIds = new Set<string>();
  private readonly groupedWrapperChildIds = new Set<string>();
  readonly approvalTimeoutKinds = new Map<string, CodexApprovalKind>();
  private lastNativeToolError: EmbeddedRunAttemptResult["lastToolError"];

  constructor(
    private readonly params: CodexRunAttemptParams,
    private readonly emitAgentEvent: (
      event: Parameters<NonNullable<CodexRunAttemptParams["onAgentEvent"]>>[0],
    ) => void,
  ) {}

  get outputTextByItem(): ReadonlyMap<string, string> {
    return this.output.textByItem;
  }

  isOutputTruncated(itemId: string): boolean {
    return this.output.isTruncated(itemId);
  }

  get toolMetas(): EmbeddedRunAttemptResult["toolMetas"] {
    return [...this.metas.values()];
  }

  getToolMeta(itemId: string): EmbeddedRunAttemptResult["toolMetas"][number] | undefined {
    return this.metas.get(itemId);
  }

  get lastToolError(): EmbeddedRunAttemptResult["lastToolError"] {
    return this.lastNativeToolError;
  }

  get hasPotentialSideEffects(): boolean {
    return this.sideEffectingNativeIds.size > 0 || this.hasDynamicSideEffects;
  }

  approvalTimeoutExplanation(itemId: string, status: NativeToolStatus): string | undefined {
    const kind = isNonSuccessItemStatus(status) && this.approvalTimeoutKinds.get(itemId);
    return kind ? codexApprovalTimeoutText(kind) : undefined;
  }

  setLastToolError(error: EmbeddedRunAttemptResult["lastToolError"]): void {
    if (!error) {
      this.lastNativeToolError = undefined;
      return;
    }
    const terminalResolution = this.params.observeToolTerminal?.({
      toolName: error.toolName,
      ...(error.meta ? { meta: error.meta } : {}),
      outcome: "failure",
      failure: {
        ...(error.errorCode ? { errorCode: error.errorCode } : {}),
        ...(error.error ? { error: error.error } : {}),
        ...(error.validationErrorSummary
          ? { validationErrorSummary: error.validationErrorSummary }
          : {}),
        ...(error.timedOut ? { timedOut: true } : {}),
        ...(error.middlewareError ? { middlewareError: true } : {}),
      },
      nativeMutation: {
        mutatingAction: error.mutatingAction === true,
        replaySafe: error.mutatingAction !== true,
      },
    });
    this.lastNativeToolError =
      terminalResolution?.lastToolError ??
      (this.lastNativeToolError?.mutatingAction && error.mutatingAction !== true
        ? this.lastNativeToolError
        : error);
  }

  recordDynamicToolResult(params: {
    callId: string;
    tool: string;
    asyncStarted?: boolean;
    terminate?: boolean;
    terminalResolution?: ReturnType<NonNullable<CodexRunAttemptParams["observeToolTerminal"]>>;
    success: boolean;
    terminalType?: "blocked" | "completed" | "error";
    sideEffectEvidence?: boolean;
    contentItems: CodexDynamicToolCallOutputContentItem[];
    details?: unknown;
    resultContentSource?: ToolTranscriptResultInput["resultContentSource"];
  }): void {
    const resultText = collectDynamicToolContentText(params.contentItems);
    const existing = this.metas.get(params.callId);
    this.metas.set(params.callId, {
      toolName: existing?.toolName ?? params.tool,
      ...(existing?.meta ? { meta: existing.meta } : {}),
      ...(params.asyncStarted === true
        ? { asyncStarted: true, ...readAsyncStartedTaskIds({ details: params.details }) }
        : {}),
      ...(params.terminate === true && params.success ? { terminate: true } : {}),
      isError: !params.success,
    });
    if (params.terminalResolution) {
      this.lastNativeToolError = params.terminalResolution.lastToolError;
    } else if (!params.success) {
      this.lastNativeToolError = {
        toolName: params.tool,
        error:
          resultText ||
          (params.terminalType === "blocked"
            ? "codex dynamic tool blocked"
            : "codex dynamic tool failed"),
      };
    } else if (this.lastNativeToolError?.mutatingAction !== true) {
      this.lastNativeToolError = undefined;
    }
    this.hasDynamicSideEffects ||= params.sideEffectEvidence === true;
  }

  handleOutputDelta(params: JsonObject, toolName: string): void {
    const itemId = readString(params, "itemId");
    const delta = readString(params, "delta");
    if (!itemId || !delta) {
      return;
    }
    const storedOutput = this.output.append(itemId, delta);
    this.rememberEcho(itemId, {
      displayText: storedOutput.text,
      rawLength: storedOutput.normalizedLength,
      rawPrefix: storedOutput.rawPrefix,
      streamedDisplay: true,
    });
    this.emitAgentEvent({
      stream: "tool",
      data: {
        phase: "update",
        outputOnly: true,
        name: toolName,
        itemId,
        toolCallId: itemId,
        partialResult: Object.freeze({
          text: storedOutput.text,
          ...(storedOutput.liveOutput
            ? { liveOutput: Object.freeze(storedOutput.liveOutput) }
            : {}),
        }),
        hideFromChannelProgress: true,
      },
    });
    if (!this.shouldEmitToolOutput()) {
      return;
    }
    if (
      this.transcriptProgressSuppressedIds.has(itemId) ||
      !shouldEmitTranscriptToolProgress(toolName)
    ) {
      return;
    }
    const state = this.resultOutputDeltaState.get(itemId) ?? {
      chars: 0,
      messages: 0,
      truncated: false,
    };
    if (state.truncated) {
      return;
    }
    const remainingChars = Math.max(0, TOOL_PROGRESS_OUTPUT_MAX_CHARS - state.chars);
    const chunk = delta.length > remainingChars ? truncateUtf16Safe(delta, remainingChars) : delta;
    state.chars += chunk.length;
    state.messages += 1;
    const reachedLimit =
      delta.length > remainingChars ||
      state.chars >= TOOL_PROGRESS_OUTPUT_MAX_CHARS ||
      state.messages >= MAX_TOOL_OUTPUT_DELTA_MESSAGES_PER_ITEM;
    if (reachedLimit) {
      state.truncated = true;
    }
    this.resultOutputDeltaState.set(itemId, state);
    this.emitToolResultMessage({
      itemId,
      text: formatNativeToolOutput(
        toolName,
        undefined,
        reachedLimit ? `${chunk}\n...(truncated)...` : chunk,
      ),
    });
  }

  recordNativeToolError(params: {
    item: CodexThreadItem;
    name: string;
    meta?: string;
    status: NativeToolStatus;
  }): void {
    const executionStarted = params.status !== "blocked";
    const mutatingAction = executionStarted && isMutatingNativeToolItem(params.item);
    const isFailure = isNonSuccessItemStatus(params.status);
    const approvalTimeoutExplanation = this.approvalTimeoutExplanation(
      params.item.id,
      params.status,
    );
    const error = isFailure
      ? (approvalTimeoutExplanation ??
        itemToolError(params.item, params.status, this.output.textByItem))
      : undefined;
    const failure = error
      ? {
          ...(approvalTimeoutExplanation ? { errorCode: "approval_timeout" as const } : {}),
          error,
          ...(approvalTimeoutExplanation ? { timedOut: true } : {}),
        }
      : {};
    const terminalResolution = this.params.observeToolTerminal?.({
      toolCallId: params.item.id,
      toolName: params.name,
      arguments: itemToolArgs(params.item),
      ...(params.meta ? { meta: params.meta } : {}),
      executionStarted,
      outcome: isFailure ? "failure" : "success",
      ...(isFailure ? { failure } : {}),
      nativeMutation: {
        mutatingAction,
        replaySafe: !mutatingAction,
      },
    });
    if (terminalResolution) {
      this.lastNativeToolError = terminalResolution.lastToolError;
      return;
    }
    if (isFailure) {
      this.lastNativeToolError = {
        toolName: params.name,
        ...(params.meta ? { meta: params.meta } : {}),
        ...failure,
        ...(mutatingAction ? { mutatingAction: true } : {}),
      };
    } else if (this.lastNativeToolError?.mutatingAction !== true) {
      this.lastNativeToolError = undefined;
    }
  }

  emitToolResultSummary(item: CodexThreadItem | undefined): void {
    if (!item || item.type === "dynamicToolCall") {
      return;
    }
    if (!this.params.onToolResult || !this.shouldEmitToolResult()) {
      return;
    }
    if (this.resultSummaryItemIds.has(item.id)) {
      return;
    }
    const toolName = itemName(item);
    const args = itemToolArgs(item);
    if (!toolName || !shouldEmitTranscriptToolProgress(toolName)) {
      return;
    }
    this.resultSummaryItemIds.add(item.id);
    const meta = this.shouldIncludeFormattedMeta(isCommandBearingToolItem(item, args))
      ? itemMeta(item, this.toolProgressDetailMode())
      : undefined;
    this.emitToolResultMessage({
      itemId: item.id,
      text: formatNativeToolSummary(toolName, meta),
    });
  }

  emitToolResultOutput(item: CodexThreadItem | undefined): void {
    if (!item || item.type === "dynamicToolCall") {
      return;
    }
    if (!this.params.onToolResult || !this.shouldEmitToolOutput()) {
      return;
    }
    if (this.resultOutputItemIds.has(item.id) || this.resultOutputDeltaState.has(item.id)) {
      return;
    }
    const toolName = itemName(item);
    const output = itemOutputText(item, this.output.textByItem);
    if (!toolName || !output || !shouldEmitTranscriptToolProgress(toolName)) {
      return;
    }
    const meta = this.shouldIncludeFormattedMeta(isCommandBearingToolItem(item, itemToolArgs(item)))
      ? itemMeta(item, this.toolProgressDetailMode())
      : undefined;
    this.emitToolResultMessage({
      itemId: item.id,
      text: formatNativeToolOutput(toolName, meta, output),
      finalOutput: true,
      isError: isNonSuccessItemStatus(itemStatus(item)),
    });
  }

  recordToolMeta(item: CodexThreadItem | undefined): void {
    if (!item) {
      return;
    }
    if (isSideEffectingNativeToolItem(item)) {
      this.sideEffectingNativeIds.add(item.id);
    } else {
      this.sideEffectingNativeIds.delete(item.id);
    }
    const toolName = itemName(item);
    if (!toolName) {
      return;
    }
    const meta = itemMeta(item, this.toolProgressDetailMode());
    const existing = this.metas.get(item.id);
    const terminalStatus = auditNativeToolTerminalStatus(item);
    const isError =
      existing?.isError ??
      (terminalStatus === "completed"
        ? false
        : terminalStatus === "failed" || terminalStatus === "blocked"
          ? true
          : undefined);
    this.metas.set(item.id, {
      toolName,
      ...(meta ? { meta } : {}),
      ...(existing?.asyncStarted
        ? {
            asyncStarted: true,
            ...(existing.asyncTaskRunId ? { asyncTaskRunId: existing.asyncTaskRunId } : {}),
            ...(existing.asyncTaskId ? { asyncTaskId: existing.asyncTaskId } : {}),
          }
        : {}),
      ...(existing?.terminate ? { terminate: true } : {}),
      ...(isError === undefined ? {} : { isError }),
    });
  }

  recordToolFailure(id: string, toolName: string, sideEffectEvidence = false): void {
    this.metas.set(id, { ...this.metas.get(id), toolName, isError: true });
    if (sideEffectEvidence) {
      this.sideEffectingNativeIds.add(id);
    }
  }

  recordTranscriptCall(params: ToolTranscriptCallInput): void {
    if (params.parentToolCallId) {
      this.groupedWrapperChildIds.add(params.parentToolCallId);
    }
    if (
      this.params.groupedToolProgress &&
      params.codeModeWrapper &&
      this.groupedWrapperChildIds.has(params.codeModeWrapperOwnerId ?? params.id)
    ) {
      if (params.codeModeWrapper === "empty") {
        this.transcriptProgressSuppressedIds.add(params.id);
      } else {
        this.groupedWrapperIds.add(params.id);
      }
      return;
    }
    if (this.params.groupedToolProgress && params.deferredGroupedCodeMode) {
      this.deferredGroupedCodeModeIds.add(params.id);
      return;
    }
    if (params.hideFromChannelProgress || !shouldEmitTranscriptToolProgress(params.name)) {
      this.transcriptProgressSuppressedIds.add(params.id);
    } else {
      this.transcriptProgressSuppressedIds.delete(params.id);
      this.emitTranscriptToolCallProgress(params);
    }
  }

  matchesEcho(text: string): boolean {
    for (const state of this.echoesByItem.values()) {
      if (state.streamedDisplayText === text || state.displayTexts.includes(text)) {
        return true;
      }
      if (
        state.streamedRawSignature &&
        text.length === state.streamedRawSignature.length &&
        text.startsWith(state.streamedRawSignature.prefix)
      ) {
        return true;
      }
      for (const signature of state.rawSignatures) {
        if (text.length === signature.length && text.startsWith(signature.prefix)) {
          return true;
        }
      }
    }
    return false;
  }

  rememberCommandAggregateOutputEcho(item: CodexThreadItem | undefined): void {
    if (item?.type !== "commandExecution" || typeof item.aggregatedOutput !== "string") {
      return;
    }
    const signature = toolOutputRawEchoSignature(item.aggregatedOutput);
    if (signature) {
      this.rememberEcho(item.id, signature);
    }
  }

  toolProgressDetailMode(): ToolProgressDetailMode {
    return resolveCodexToolProgressDetailMode(this.params.toolProgressDetail);
  }

  private emitToolResultMessage(params: {
    itemId: string;
    text: string;
    finalOutput?: boolean;
    activity?: { name: string; outcome: "running" | "done" | "failed" | "unknown" };
    isError?: boolean;
  }): void {
    const rawText = params.text.trim();
    const text = truncateNativeToolTranscriptText(rawText, "Codex");
    if (!text) {
      return;
    }
    this.rememberEcho(params.itemId, { displayText: text, rawText });
    if (params.finalOutput) {
      this.resultOutputItemIds.add(params.itemId);
    }
    try {
      void Promise.resolve(
        this.params.onToolResult?.({
          text,
          ...((this.params.messageChannel || this.params.messageProvider) && {
            channelData: {
              openclawToolProgressId: `tool:${params.itemId}`,
              ...(this.params.groupedToolProgress && params.activity
                ? { openclawToolActivity: params.activity }
                : {}),
            },
          }),
          ...(params.isError === true ? { isError: true } : {}),
        }),
      ).catch(() => {});
    } catch {}
  }

  private shouldEmitToolResult(): boolean {
    return shouldEmitCodexToolSummary(this.params);
  }

  private shouldEmitToolOutput(): boolean {
    return typeof this.params.shouldEmitToolOutput === "function"
      ? this.params.shouldEmitToolOutput()
      : this.params.verboseLevel === "full";
  }

  private shouldIncludeFormattedMeta(commandBearing: boolean): boolean {
    const channel = this.params.messageChannel ?? this.params.messageProvider;
    return !commandBearing || (!channel && this.shouldEmitToolOutput());
  }

  private emitTranscriptToolCallProgress(params: ToolTranscriptCallInput): void {
    if (params.name === "progress_card") {
      return;
    }
    this.transcriptProgressCallIds.add(params.id);
    const args = asNonArrayRecord(params.arguments);
    const meta = this.shouldIncludeFormattedMeta(isCodexCommandBearingToolCall(params.name, args))
      ? inferToolMetaFromArgs(params.name, args, {
          detailMode: this.toolProgressDetailMode(),
        })
      : undefined;
    if (
      !this.params.onToolResult ||
      !this.shouldEmitToolResult() ||
      this.resultSummaryItemIds.has(params.id) ||
      this.resultOutputDeltaState.has(params.id)
    ) {
      return;
    }
    this.resultSummaryItemIds.add(params.id);
    this.emitToolResultMessage({
      itemId: params.id,
      text: formatNativeToolSummary(params.name, meta),
      activity: { name: params.name, outcome: "running" },
    });
  }

  recordTranscriptResult(params: ToolTranscriptResultInput): void {
    if (params.hideFromChannelProgress) {
      return;
    }
    if (this.params.groupedToolProgress && this.deferredGroupedCodeModeIds.delete(params.id)) {
      if (this.groupedWrapperChildIds.has(params.codeModeWrapperOwnerId ?? params.id)) {
        if (params.codeModeWrapper === "empty") {
          this.transcriptProgressSuppressedIds.add(params.id);
          return;
        }
        if (params.codeModeWrapper === "with-output") {
          this.groupedWrapperIds.add(params.id);
        }
      }
    }
    if (
      (params.name === "progress_card" && !params.isError) ||
      this.transcriptProgressSuppressedIds.has(params.id) ||
      !shouldEmitTranscriptToolProgress(params.name)
    ) {
      return;
    }
    if (params.name === "progress_card" && this.shouldEmitToolResult()) {
      this.emitToolResultMessage({
        itemId: params.id,
        text: formatNativeToolSummary(params.name),
        isError: true,
      });
    }
    const wrapper = this.groupedWrapperIds.delete(params.id);
    if (params.yieldedWhileRunning && !wrapper) {
      // A yielded cell keeps its original notice running until the owning Wait settles it.
      return;
    }
    if (!wrapper && !this.transcriptProgressCallIds.has(params.id)) {
      this.emitTranscriptToolCallProgress({ id: params.id, name: params.name, arguments: {} });
    }
    if (
      this.params.groupedToolProgress &&
      !wrapper &&
      this.shouldEmitToolResult() &&
      this.resultSummaryItemIds.has(params.id)
    ) {
      const outcome = params.outcomeUnknown ? "unknown" : params.isError ? "failed" : "done";
      this.emitToolResultMessage({
        itemId: params.id,
        text: formatNativeToolSummary(params.name),
        activity: { name: params.name, outcome },
      });
    }
    if (
      !this.params.onToolResult ||
      !this.shouldEmitToolOutput() ||
      this.resultOutputItemIds.has(params.id) ||
      this.resultOutputDeltaState.has(params.id)
    ) {
      return;
    }
    const text = params.text?.trim();
    if (text) {
      this.emitToolResultMessage({
        itemId: params.id,
        text: formatNativeToolOutput(params.name, undefined, text),
        finalOutput: true,
        isError: params.isError,
      });
    }
  }

  private rememberEcho(
    itemId: string,
    signature: {
      displayText?: string;
      rawText?: string;
      rawLength?: number;
      rawPrefix?: string;
      streamedDisplay?: boolean;
    },
  ): void {
    if (!itemId) {
      return;
    }
    const existing = this.echoesByItem.get(itemId) ?? { displayTexts: [], rawSignatures: [] };
    const displayText = signature.displayText?.trim();
    if (displayText) {
      if (signature.streamedDisplay) {
        existing.streamedDisplayText = displayText;
      } else if (!existing.displayTexts.includes(displayText)) {
        if (existing.displayTexts.length >= TOOL_PROGRESS_ECHO_SIGNATURE_CAP) {
          existing.displayTexts.shift();
        }
        existing.displayTexts.push(displayText);
      }
    }
    const rawText = signature.rawText?.trim();
    const rawLength = signature.rawLength ?? rawText?.length;
    const rawPrefix = signature.rawPrefix?.trim() ?? rawText;
    if (
      rawLength !== undefined &&
      rawPrefix &&
      rawPrefix.length >= TOOL_PROGRESS_ECHO_PREFIX_MIN_CHARS
    ) {
      const next: ToolProgressRawSignature = {
        length: rawLength,
        prefix: rawPrefix.slice(0, TOOL_TRANSCRIPT_OUTPUT_MAX_CHARS),
      };
      if (signature.streamedDisplay) {
        existing.streamedRawSignature = next;
      } else {
        const matchIndex = existing.rawSignatures.findIndex(
          (entry) => entry.prefix === next.prefix,
        );
        if (matchIndex >= 0) {
          existing.rawSignatures[matchIndex] = next;
        } else {
          if (existing.rawSignatures.length >= TOOL_PROGRESS_ECHO_SIGNATURE_CAP) {
            existing.rawSignatures.shift();
          }
          existing.rawSignatures.push(next);
        }
      }
    }
    this.echoesByItem.set(itemId, existing);
  }
}
