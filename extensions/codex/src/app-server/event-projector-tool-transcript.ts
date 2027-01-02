import path from "node:path";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  runAgentHarnessAfterToolCallHook,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { withToolResultContentSource } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { ToolCall } from "openclaw/plugin-sdk/llm";
import { asDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import {
  codeModeCommandFailed,
  isCodeModeNestedCallId,
  readCodeModeNativeCall,
  readCodeModeResult,
  codeModeScriptUsesTools,
  codeModeWrapperKind,
  type CodeModeNativeCall,
} from "./event-projector-code-mode.js";
import {
  auditNativeToolTerminalStatus,
  isMutatingNativeToolItem,
  isNonSuccessItemStatus,
  isProjectedNativeToolItem,
  itemName,
  itemStatus,
} from "./event-projector-items.js";
import {
  isNativePostToolUseRelayItem,
  itemMeta,
  itemToolArgs,
  itemToolError,
  itemToolResult,
  itemTrajectoryOutputText,
  itemTranscriptResultText,
  readInterceptedNativePatchInput,
} from "./event-projector-tool-items.js";
import {
  collectDynamicToolContentText,
  readCodexResponseOutput,
} from "./event-projector-tool-output.js";
import {
  CodexToolProgressProjection,
  type ToolTranscriptCallInput,
  type ToolTranscriptResultInput,
} from "./event-projector-tool-progress.js";
import { resolveCodexLocalRuntimeAttribution } from "./local-runtime-attribution.js";
import {
  isJsonObject,
  type CodexDynamicToolCallOutputContentItem,
  type CodexThreadItem,
  type JsonObject,
} from "./protocol.js";
import { readCodexMirroredSessionHistoryMessages } from "./session-history.js";
import type { CodexTrajectoryRecorder } from "./trajectory.js";
import type { CodexTranscriptCheckpointEntry } from "./transcript-checkpoint.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

const MISSING_TOOL_RESULT_ERROR =
  "OpenClaw recorded a native Codex tool.call without a matching tool.result before the turn completed.";
const NATIVE_PATCH_REJECTION_RE =
  /^\s*(?:patch rejected:\s*writing outside of the project;\s*rejected by user approval settings|apply_patch verification failed:\s*\S[\s\S]*)\s*$/iu;
const NATIVE_COMMAND_WORKSPACE_REJECTION_RE =
  /^\s*command rejected:\s*writing outside of the project;\s*rejected by user approval settings\s*$/iu;
const CODE_MODE_YIELD_RE = /^\s*Script running with cell ID (\S+)/u;
const MAX_TOOL_APPROVAL_REVIEWS = 16;

type ToolApprovalReviewOutcome = "approved" | "denied" | "reviewing";

type ToolApprovalReviewState = {
  reviews: JsonObject[];
  denied: boolean;
  unresolvedReviewIds: Set<string> | null;
};

function toolApprovalReviewOutcome(state: ToolApprovalReviewState): ToolApprovalReviewOutcome {
  return state.denied
    ? "denied"
    : state.unresolvedReviewIds === null || state.unresolvedReviewIds.size > 0
      ? "reviewing"
      : "approved";
}

function canConfirmNativeReads(command: unknown): boolean {
  return (
    typeof command === "string" &&
    command.trim().length > 0 &&
    !/[|;\r\n&]/.test(command.replaceAll("&&", ""))
  );
}

export class CodexToolTranscriptProjection {
  private readonly messages: AgentMessage[] = [];
  private readonly resultIds = new Set<string>();
  private readonly callsById = new Map<string, ToolCall>();
  private readonly trajectoryResultIds = new Set<string>();
  private readonly trajectoryNamesById = new Map<string, string>();
  private readonly trajectoryItemsById = new Map<string, CodexThreadItem>();
  private readonly afterToolCallObservedItemIds = new Set<string>();
  private readonly nativeSkillReadItemIds = new Set<string>();
  private readonly nativeMcpAppResultDetails = new Map<string, unknown>();
  private readonly approvalReviewsByCallId = new Map<string, ToolApprovalReviewState>();
  private readonly rawNativeToolOutputByCallId = new Map<string, string>();
  private readonly pendingRawOutputIds = new Set<string>();
  private readonly rawCallsById = new Map<string, ToolTranscriptCallInput>();
  private readonly runningCodeModeCellIds = new Set<string>();
  // A yielded script keeps running until a `wait` on its Codex cell ID settles it.
  private readonly yieldedCodeModeCallIdsByCell = new Map<string, string>();
  private readonly codeModeNativeCallsByCallId = new Map<
    string,
    {
      call: CodeModeNativeCall;
      nativeItemObserved: boolean;
    }
  >();

  constructor(
    private readonly params: CodexRunAttemptParams,
    private readonly threadId: string,
    private readonly turnId: string,
    private readonly progress: CodexToolProgressProjection,
    private readonly nextTranscriptTimestamp: () => number,
    private readonly options: {
      nativePostToolUseRelayEnabled?: boolean;
      prepareNativeMcpAppResultDetails?: (item: CodexThreadItem) => Promise<unknown>;
      trajectoryRecorder?: CodexTrajectoryRecorder | null;
      checkpointMessage?: (entry: CodexTranscriptCheckpointEntry) => void;
    } = {},
  ) {}

  get transcriptMessages(): readonly AgentMessage[] {
    return this.messages;
  }

  rawToolName(callId: string): string | undefined {
    return this.rawCallsById.get(callId)?.name;
  }

  recordToolApprovalReview(
    toolCallId: string,
    reviewId: string,
    status: string,
    review: JsonObject,
  ): ToolApprovalReviewOutcome {
    const state = this.approvalReviewsByCallId.get(toolCallId) ?? {
      reviews: [],
      denied: false,
      unresolvedReviewIds: new Set<string>(),
    };
    state.reviews = [
      ...state.reviews.filter((candidate) => candidate.id !== reviewId),
      review,
    ].slice(-MAX_TOOL_APPROVAL_REVIEWS);
    state.denied ||= ["denied", "timed_out", "aborted"].includes(status);
    const unresolved = state.unresolvedReviewIds;
    if (status === "in_progress") {
      state.unresolvedReviewIds =
        unresolved && (unresolved.size < MAX_TOOL_APPROVAL_REVIEWS || unresolved.has(reviewId))
          ? unresolved.add(reviewId)
          : null;
    } else {
      unresolved?.delete(reviewId);
    }
    this.approvalReviewsByCallId.set(toolCallId, state);
    return toolApprovalReviewOutcome(state);
  }

  finalizeToolApprovalReviews(toolCallId: string): ToolApprovalReviewOutcome | undefined {
    const state = this.approvalReviewsByCallId.get(toolCallId);
    if (!state) {
      return undefined;
    }
    state.unresolvedReviewIds = new Set();
    return toolApprovalReviewOutcome(state);
  }

  recordDynamicToolResult(
    params: {
      callId: string;
      tool: string;
      success: boolean;
      contentItems: CodexDynamicToolCallOutputContentItem[];
      details?: unknown;
    },
    resultContentSource?: ToolTranscriptResultInput["resultContentSource"],
  ): void {
    this.recordToolResult({
      id: params.callId,
      name: params.tool,
      text: collectDynamicToolContentText(params.contentItems),
      isError: !params.success,
      details: params.details,
      ...(resultContentSource ? { resultContentSource } : {}),
    });
  }

  recordNativeToolCall(item: CodexThreadItem | undefined): void {
    if (item) {
      const call = this.nativeTranscriptCall(item);
      if (!call) {
        return;
      }
      const name = call.name;
      for (const pending of this.codeModeNativeCallsByCallId.values()) {
        if (pending.call.name === name) {
          pending.nativeItemObserved = true;
        }
      }
      this.recordToolCall(call);
    }
  }

  recordNativeToolResult(item: CodexThreadItem | undefined, details?: unknown): void {
    if (!item || this.resultIds.has(item.id)) {
      return;
    }
    const name =
      item.type === "collabAgentToolCall" || item.type === "subAgentActivity"
        ? this.rawCallsById.get(item.id)?.name
        : isProjectedNativeToolItem(item)
          ? itemName(item)
          : undefined;
    if (!name) {
      return;
    }
    const status = itemStatus(item);
    const approvalTimeoutExplanation = this.progress.approvalTimeoutExplanation(item.id, status);
    this.recordToolResult(
      {
        id: item.id,
        name,
        text:
          approvalTimeoutExplanation ??
          this.rawNativeToolOutputByCallId.get(item.id) ??
          itemTranscriptResultText(item, this.progress.outputTextByItem),
        isError: isNonSuccessItemStatus(status),
        ...(item.type === "commandExecution" &&
        item.aggregatedOutput == null &&
        this.progress.isOutputTruncated(item.id)
          ? { captureTruncated: true }
          : {}),
        details,
        ...(item.type === "webSearch" ? { resultContentSource: "network" } : {}),
      },
      auditNativeToolTerminalStatus(item) === "unknown",
    );
    this.progress.approvalTimeoutKinds.delete(item.id);
  }

  private nativeTranscriptCall(item: CodexThreadItem): ToolTranscriptCallInput | undefined {
    if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") {
      return this.rawCallsById.get(item.id);
    }
    const name = itemName(item);
    return isProjectedNativeToolItem(item) && name
      ? { id: item.id, name, arguments: itemToolArgs(item) }
      : undefined;
  }

  recordRawNativeToolItem(item: JsonObject): void {
    const type = readString(item, "type");
    const callId = readString(item, "call_id") ?? readString(item, "callId");
    if (!callId) {
      return;
    }
    if (
      (type === "custom_tool_call" || type === "function_call") &&
      typeof item.name === "string"
    ) {
      this.rawCallsById.set(callId, {
        id: callId,
        name: item.name,
        arguments:
          type === "custom_tool_call" ? { input: item.input } : { arguments: item.arguments },
      });
      this.pendingRawOutputIds.add(callId);
    }
    if (
      (type === "custom_tool_call" || type === "function_call") &&
      (item.name === "apply_patch" || item.name === "exec_command" || item.name === "exec")
    ) {
      let args: Record<string, unknown> | undefined;
      if (
        type === "custom_tool_call" &&
        item.name === "apply_patch" &&
        typeof item.input === "string"
      ) {
        args = { input: item.input };
      } else if (type === "custom_tool_call" && item.name === "exec") {
        const call = readCodeModeNativeCall(item.input);
        this.runningCodeModeCellIds.add(callId);
        if (call) {
          this.codeModeNativeCallsByCallId.set(callId, { call, nativeItemObserved: false });
        } else {
          this.recordToolCall({
            id: callId,
            name: "exec",
            arguments: { input: item.input },
            deferredGroupedCodeMode: codeModeScriptUsesTools(item.input),
          });
        }
        return;
      } else if (type === "function_call" && typeof item.arguments === "string") {
        try {
          const parsed: unknown = JSON.parse(item.arguments);
          if (isJsonObject(parsed)) {
            if (item.name === "apply_patch") {
              args = parsed;
            } else {
              const command = readString(parsed, "cmd") ?? readString(parsed, "command");
              const patch = readInterceptedNativePatchInput(command);
              if (patch) {
                const workdir = readString(parsed, "workdir") ?? readString(parsed, "cwd");
                const cwd = patch.cwd
                  ? workdir && !path.isAbsolute(patch.cwd)
                    ? path.join(workdir, patch.cwd)
                    : patch.cwd
                  : workdir;
                args = { input: patch.input, ...(cwd ? { cwd } : {}) };
              }
            }
          }
        } catch {
          return;
        }
      }
      if (args) {
        this.recordToolCall({ id: callId, name: "apply_patch", arguments: args });
      }
      return;
    }
    if (type !== "custom_tool_call_output" && type !== "function_call_output") {
      return;
    }
    this.pendingRawOutputIds.delete(callId);
    const text = readCodexResponseOutput(item);
    if (text === undefined) {
      return;
    }
    this.rawNativeToolOutputByCallId.set(callId, text);
    const rawCall = this.rawCallsById.get(callId);
    const responseText =
      typeof item.output === "string"
        ? item.output
        : collectDynamicToolContentText(item.output as CodexThreadItem["contentItems"]);
    const execution = readCodeModeResult(rawCall?.name, responseText);
    const codeModeCall = this.codeModeNativeCallsByCallId.get(callId);
    this.codeModeNativeCallsByCallId.delete(callId);
    const yieldedCell = CODE_MODE_YIELD_RE.exec(responseText)?.[1];
    if (rawCall?.name === "exec" && yieldedCell) {
      this.yieldedCodeModeCallIdsByCell.set(yieldedCell, callId);
    } else {
      this.runningCodeModeCellIds.delete(callId);
    }
    let waitOwnerCellId: string | undefined;
    if (rawCall?.name === "wait") {
      const waitedCell = readCodeModeWaitCellId(rawCall.arguments);
      const owner = waitedCell ? this.yieldedCodeModeCallIdsByCell.get(waitedCell) : undefined;
      if (waitedCell && owner) {
        waitOwnerCellId = owner;
        if (!yieldedCell) {
          this.yieldedCodeModeCallIdsByCell.delete(waitedCell);
          this.runningCodeModeCellIds.delete(owner);
        }
      }
    }
    if (codeModeCall && !codeModeCall.nativeItemObserved) {
      const commandExecuted =
        execution?.[1]?.toLowerCase() === "completed" && codeModeCall.call.name === "bash";
      const failed =
        execution?.[1]?.toLowerCase() === "failed" ||
        (commandExecuted && codeModeCommandFailed(execution[2] ?? ""));
      if (failed) {
        const failure = execution?.[2]?.replace(/^Script error:\s*/iu, "").trim() || text;
        this.progress.recordToolFailure(callId, codeModeCall.call.name, commandExecuted);
        this.recordToolCall({
          id: callId,
          ...codeModeCall.call,
        });
        this.recordToolResult({
          id: callId,
          name: codeModeCall.call.name,
          text: failure,
          isError: true,
        });
        return;
      }
    }
    const result = this.messages.find(
      (message): message is Extract<AgentMessage, { role: "toolResult" }> =>
        message.role === "toolResult" && message.toolCallId === callId,
    );
    if (!result) {
      const codeModeCell = type === "custom_tool_call_output" && rawCall?.name === "exec";
      if (rawCall && (codeModeCell || !this.callsById.has(callId))) {
        const isCommandFallback =
          type === "function_call_output" && rawCall.name === "exec_command";
        const name = isCommandFallback ? "bash" : rawCall.name;
        let args = rawCall.arguments;
        if (isCommandFallback && isJsonObject(args) && typeof args.arguments === "string") {
          try {
            const parsed: unknown = JSON.parse(args.arguments);
            if (isJsonObject(parsed)) {
              const cwd = readString(parsed, "workdir") ?? readString(parsed, "cwd");
              args = {
                command: readString(parsed, "cmd") ?? readString(parsed, "command"),
                ...(cwd !== undefined ? { cwd } : {}),
              };
            }
          } catch {}
        }
        const commandWorkspaceRejected =
          isCommandFallback && NATIVE_COMMAND_WORKSPACE_REJECTION_RE.test(text);
        if (commandWorkspaceRejected) {
          this.progress.recordToolFailure(callId, name);
        }
        const yieldedExecEnvelope = rawCall.name === "exec" && Boolean(yieldedCell);
        const isError = commandWorkspaceRejected || execution?.[1]?.toLowerCase() === "failed";
        this.recordToolCall({
          ...rawCall,
          name,
          arguments: args,
          codeModeWrapper: codeModeWrapperKind(name, responseText, execution),
          ...(waitOwnerCellId ? { codeModeWrapperOwnerId: waitOwnerCellId } : {}),
          ...(waitOwnerCellId ? { hideFromChannelProgress: true } : {}),
        });
        this.recordToolResult({
          id: callId,
          name,
          text,
          codeModeWrapper: codeModeWrapperKind(name, responseText, execution),
          ...(waitOwnerCellId ? { codeModeWrapperOwnerId: waitOwnerCellId } : {}),
          ...(waitOwnerCellId ? { hideFromChannelProgress: true } : {}),
          ...(yieldedExecEnvelope ? { yieldedWhileRunning: true } : {}),
          isError,
          ...(!execution && !commandWorkspaceRejected ? { outcomeUnknown: true } : {}),
        });
        if (waitOwnerCellId && !yieldedCell) {
          this.progress.recordTranscriptResult({
            id: waitOwnerCellId,
            name: this.callsById.get(waitOwnerCellId)?.name ?? "exec",
            text: undefined,
            isError,
            ...(execution ? {} : { outcomeUnknown: true }),
          });
        }
      } else if (
        this.callsById.get(callId)?.name === "apply_patch" &&
        NATIVE_PATCH_REJECTION_RE.test(text)
      ) {
        this.progress.recordToolFailure(callId, "apply_patch");
        this.recordToolResult({
          id: callId,
          name: "apply_patch",
          text,
          isError: true,
        });
      }
      return;
    }
    const replacement = this.createToolResultMessage({
      id: callId,
      name: result.toolName,
      text,
      isError: result.isError,
    });
    result.content = replacement.content;
    const metadata = Reflect.get(result, "__openclaw");
    Reflect.set(result, "__openclaw", {
      ...(isJsonObject(metadata) ? metadata : {}),
      toolOutput: { source: "provider-response", modelInput: "unverified" },
    });
  }

  async prepareNativeToolResultDetails(item: CodexThreadItem | undefined): Promise<unknown> {
    const preparedDetails =
      item?.type === "commandExecution" && typeof item.exitCode === "number"
        ? { exitCode: item.exitCode }
        : await this.prepareNativeMcpAppResultDetails(item);
    const approvalReviewState = item ? this.approvalReviewsByCallId.get(item.id) : undefined;
    const reviewDetails = approvalReviewState
      ? {
          approvalReviews: approvalReviewState.reviews,
          approvalReviewOutcome: toolApprovalReviewOutcome(approvalReviewState),
        }
      : undefined;
    return reviewDetails
      ? isJsonObject(preparedDetails)
        ? { ...preparedDetails, ...reviewDetails }
        : {
            ...(preparedDetails !== undefined ? { toolDetails: preparedDetails } : {}),
            ...reviewDetails,
          }
      : preparedDetails;
  }

  private async prepareNativeMcpAppResultDetails(
    item: CodexThreadItem | undefined,
  ): Promise<unknown> {
    if (!item || item.type !== "mcpToolCall" || itemStatus(item) === "running") {
      return undefined;
    }
    if (this.nativeMcpAppResultDetails.has(item.id)) {
      return this.nativeMcpAppResultDetails.get(item.id);
    }
    if (!this.options.prepareNativeMcpAppResultDetails) {
      return undefined;
    }
    this.nativeMcpAppResultDetails.set(item.id, undefined);
    try {
      const details = await this.options.prepareNativeMcpAppResultDetails(item);
      if (details !== undefined) {
        this.nativeMcpAppResultDetails.set(item.id, details);
      }
      return details;
    } catch (error) {
      embeddedAgentLog.debug("codex native MCP App preview preparation failed", {
        itemId: item.id,
        error,
      });
      return undefined;
    }
  }

  recordTrajectoryEvent(params: {
    phase: "start" | "result";
    item: CodexThreadItem;
    name: string;
    args?: Record<string, unknown>;
    status: ReturnType<typeof itemStatus>;
  }): void {
    if (params.phase === "start") {
      this.trajectoryNamesById.set(params.item.id, params.name);
      this.trajectoryItemsById.set(params.item.id, params.item);
      this.options.trajectoryRecorder?.recordEvent("tool.call", {
        threadId: this.threadId,
        turnId: this.turnId,
        itemId: params.item.id,
        toolCallId: params.item.id,
        name: params.name,
        arguments: params.args,
      });
      return;
    }
    this.trajectoryResultIds.add(params.item.id);
    if (!this.options.trajectoryRecorder) {
      return;
    }
    const toolResult = itemToolResult(params.item);
    const output =
      this.progress.approvalTimeoutExplanation(params.item.id, params.status) ??
      itemTrajectoryOutputText(params.item, this.progress.outputTextByItem);
    const status =
      params.status === "running" ? "running" : auditNativeToolTerminalStatus(params.item);
    this.options.trajectoryRecorder.recordEvent("tool.result", {
      threadId: this.threadId,
      turnId: this.turnId,
      itemId: params.item.id,
      toolCallId: params.item.id,
      name: params.name,
      status,
      isError: isNonSuccessItemStatus(params.status),
      ...(status === "running" || status === "unknown" ? {} : { success: status === "completed" }),
      ...(toolResult ? { result: toolResult } : {}),
      ...(output ? { output } : {}),
    });
  }

  emitAfterToolCallObservation(item: CodexThreadItem): void {
    this.recordNativeSkillReads(item);
    if (
      !isProjectedNativeToolItem(item) ||
      this.afterToolCallObservedItemIds.has(item.id) ||
      (this.options.nativePostToolUseRelayEnabled && isNativePostToolUseRelayItem(item))
    ) {
      return;
    }
    const name = itemName(item);
    const status = itemStatus(item);
    if (!name || status === "running") {
      return;
    }
    this.afterToolCallObservedItemIds.add(item.id);
    const result = itemToolResult(item);
    const error =
      this.progress.approvalTimeoutExplanation(item.id, status) ??
      itemToolError(item, status, this.progress.outputTextByItem);
    const startedAt = resolveStartedAtFromDurationMs(item.durationMs);
    const hookParams = {
      toolName: name,
      toolCallId: item.id,
      runId: this.params.runId,
      agentId: this.params.agentId,
      sessionId: this.params.sessionId,
      sessionKey: this.params.sessionKey,
      startArgs: itemToolArgs(item) ?? {},
      ...(result !== undefined ? { result } : {}),
      ...(error ? { error } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
    setImmediate(() => {
      void runAgentHarnessAfterToolCallHook(hookParams);
    });
  }

  private recordNativeSkillReads(item: CodexThreadItem): void {
    const record = this.params.hostCapabilities?.recordNativeSkillUse;
    const toolName = itemName(item);
    if (
      !record ||
      !toolName ||
      item.type !== "commandExecution" ||
      item.status !== "completed" ||
      item.exitCode !== 0 ||
      !canConfirmNativeReads(item.command) ||
      this.nativeSkillReadItemIds.has(item.id)
    ) {
      return;
    }
    this.nativeSkillReadItemIds.add(item.id);
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const readPaths = new Set(
      actions.flatMap((action) =>
        isJsonObject(action) && action.type === "read" && typeof action.path === "string"
          ? [action.path]
          : [],
      ),
    );
    for (const readPath of readPaths) {
      record({
        path: readPath,
        activation: "read",
        ...(item.cwd ? { cwd: item.cwd } : {}),
        toolName,
        toolCallId: item.id,
      });
    }
  }

  synthesizeMissingToolResults(params: {
    synthesize: boolean;
    locallyReleasedCallId?: string;
    terminalDisposition: "prompt_error" | "tool_error" | "diagnostic_only";
    retainedCommands?: ReadonlyMap<string, string>;
  }): string | undefined {
    if (!params.synthesize || (!this.callsById.size && !this.trajectoryNamesById.size)) {
      return undefined;
    }
    const released = params.locallyReleasedCallId
      ? this.callsById.get(params.locallyReleasedCallId)
      : undefined;
    // Codex interrupts active cells together. A nested tool has no unambiguous
    // parent when another cell is still running, even after a wait receipt.
    const releasedBy = released && this.resultIds.has(released.id) ? released.name : undefined;
    const missingTranscript: Array<[string, string]> = [];
    for (const call of this.callsById.values()) {
      if (this.resultIds.has(call.id)) {
        continue;
      }
      if (
        releasedBy &&
        this.runningCodeModeCellIds.has(call.id) &&
        this.pendingRawOutputIds.has(call.id)
      ) {
        this.recordToolResult({
          id: call.id,
          name: call.name,
          text: `Code Mode interrupted after ${releasedBy} ${releasedBy === "sessions_yield" ? "paused" : "ended"} the turn. The script's final outcome is unknown.`,
          isError: false,
          outcomeUnknown: true,
          details: { status: "interrupted", reason: releasedBy },
        });
      } else {
        missingTranscript.push([call.id, call.name]);
      }
    }
    const missingTrajectory: Array<[string, string]> = [];
    for (const entry of this.trajectoryNamesById) {
      if (!this.trajectoryResultIds.has(entry[0])) {
        missingTrajectory.push(entry);
      }
    }
    if (missingTranscript.length === 0 && missingTrajectory.length === 0) {
      return undefined;
    }
    for (const [id, name] of missingTranscript) {
      const processId = params.retainedCommands?.get(id);
      this.recordToolResult({
        id,
        name,
        text: processId
          ? formatRetainedCommandResult(processId)
          : formatMissingToolResultError({ id, name }),
        isError: !processId,
        ...(processId ? { outcomeUnknown: true as const } : {}),
        details: processId ? { status: "running", processId } : { reason: "missing_tool_result" },
      });
    }
    for (const [id, name] of missingTrajectory) {
      this.trajectoryResultIds.add(id);
      const processId = params.retainedCommands?.get(id);
      const text = processId
        ? formatRetainedCommandResult(processId)
        : formatMissingToolResultError({ id, name });
      this.options.trajectoryRecorder?.recordEvent("tool.result", {
        threadId: this.threadId,
        turnId: this.turnId,
        itemId: id,
        toolCallId: id,
        name,
        status: processId ? "running" : "failed",
        isError: !processId,
        ...(!processId ? { success: false } : {}),
        result: processId
          ? { status: "running", processId }
          : { status: "failed", reason: "missing_tool_result" },
        output: text,
      });
    }
    const missingResults = [...missingTranscript, ...missingTrajectory].filter(
      ([id]) => !params.retainedCommands?.get(id),
    );
    if (missingResults.length === 0) {
      return undefined;
    }
    if (params.terminalDisposition === "tool_error") {
      this.recordMissingToolError(missingResults);
      return undefined;
    }
    if (params.terminalDisposition === "diagnostic_only") {
      return undefined;
    }
    const missingCount = new Set(missingResults.map(([id]) => id)).size;
    return missingCount === 1
      ? MISSING_TOOL_RESULT_ERROR
      : `${MISSING_TOOL_RESULT_ERROR} missingToolResultCount=${missingCount}`;
  }

  async readMirroredSessionMessages(signal?: AbortSignal): Promise<AgentMessage[]> {
    return (
      (await readCodexMirroredSessionHistoryMessages(
        {
          agentId: this.params.agentId,
          sessionFile: this.params.sessionFile,
          sessionId: this.params.sessionId,
          sessionKey: this.params.sessionKey,
          sessionTarget: this.params.sessionTarget,
        },
        undefined,
        signal,
      )) ?? []
    );
  }

  recordToolCall(params: ToolTranscriptCallInput): void {
    if (!params.id || !params.name || this.callsById.has(params.id)) {
      return;
    }
    // Codex names nested Code Mode calls exec-<uuid> without saying which script ran them.
    // With overlapping scripts the owner is ambiguous, so the call stays unlinked.
    const cellId =
      this.runningCodeModeCellIds.size === 1 && isCodeModeNestedCallId(params.id)
        ? this.runningCodeModeCellIds.values().next().value
        : undefined;
    const parentToolCallId = cellId !== params.id ? cellId : undefined;
    const cell = parentToolCallId ? this.rawCallsById.get(parentToolCallId) : undefined;
    if (cell) {
      this.recordToolCall({ ...cell, deferredGroupedCodeMode: true });
    }
    const message = attachCodexMirrorIdentity(
      this.createToolCallMessage(params, parentToolCallId),
      `${this.turnId}:tool:${params.id}:call`,
    );
    this.progress.recordTranscriptCall(parentToolCallId ? { ...params, parentToolCallId } : params);
    this.messages.push(message);
    this.options.checkpointMessage?.({ read: () => message });
  }

  recordToolResult(params: ToolTranscriptResultInput, progressOutcomeUnknown = false): void {
    if (!params.id || !params.name || this.resultIds.has(params.id)) {
      return;
    }
    this.resultIds.add(params.id);
    this.progress.recordTranscriptResult(
      progressOutcomeUnknown ? { ...params, outcomeUnknown: true } : params,
    );
    const message = withToolResultContentSource(
      attachCodexMirrorIdentity(
        this.createToolResultMessage(params),
        `${this.turnId}:tool:${params.id}:result`,
      ),
      params.resultContentSource,
    );
    this.messages.push(message);
    this.options.checkpointMessage?.({
      read: () => message,
      ready: (steering) => steering || !this.pendingRawOutputIds.has(params.id),
    });
  }

  private recordMissingToolError(missing: Array<[string, string]>): void {
    const first = missing.find(([, name]) => Boolean(name));
    if (!first || !first[0]) {
      return;
    }
    const [firstMissingId, recordedName] = first;
    const name = this.callsById.get(firstMissingId)?.name ?? recordedName;
    const item = this.trajectoryItemsById.get(firstMissingId);
    const meta = item
      ? itemMeta(item, this.progress.toolProgressDetailMode())
      : this.progress.getToolMeta(firstMissingId)?.meta;
    this.progress.setLastToolError({
      toolName: name,
      ...(meta ? { meta } : {}),
      error: formatMissingToolResultError({ id: firstMissingId, name }),
      ...(item && isMutatingNativeToolItem(item) ? { mutatingAction: true } : {}),
    });
  }

  private createToolCallMessage(
    params: ToolTranscriptCallInput,
    parentToolCallId: string | undefined,
  ): AgentMessage {
    const attribution = resolveCodexLocalRuntimeAttribution(this.params);
    const message = createAgentHarnessToolCallMessage(
      {
        ...attribution,
        api: attribution.api ?? "openai-chatgpt-responses",
        modelId: this.params.modelId,
      },
      params,
      this.nextTranscriptTimestamp(),
    );
    for (const block of message.content) {
      if (block.type === "toolCall") {
        if (parentToolCallId) {
          block.parentToolCallId = parentToolCallId;
        }
        this.callsById.set(block.id, block);
      }
    }
    return message;
  }

  private createToolResultMessage(params: ToolTranscriptResultInput) {
    const response = this.rawNativeToolOutputByCallId.get(params.id);
    const message = createAgentHarnessToolResultMessage(
      { ...params, text: response ?? params.text },
      this.nextTranscriptTimestamp(),
    );
    return {
      ...message,
      __openclaw: {
        toolOutput: {
          source: response === undefined ? "execution" : "provider-response",
          modelInput: "unverified",
          ...(params.outcomeUnknown ? { outcome: "unknown" } : {}),
          ...(response === undefined && params.captureTruncated ? { captureTruncated: true } : {}),
        },
      },
    };
  }
}

function formatRetainedCommandResult(processId: string): string {
  return `Native command is still running with session handle ${processId}. Its final outcome is not yet available; use the native process-wait tool to collect it.`;
}

function formatMissingToolResultError(params: { id: string; name: string }): string {
  return `${MISSING_TOOL_RESULT_ERROR} toolCallId=${params.id}; toolName=${params.name}`;
}

function resolveStartedAtFromDurationMs(durationMs: unknown): number | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
    return undefined;
  }
  return asDateTimestampMs(Date.now() - Math.max(0, durationMs));
}

function readCodeModeWaitCellId(args: unknown): string | undefined {
  if (!isJsonObject(args) || typeof args.arguments !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(args.arguments);
    const cellId = isJsonObject(parsed) ? parsed.cell_id : undefined;
    return typeof cellId === "string" || typeof cellId === "number" ? String(cellId) : undefined;
  } catch {
    return undefined;
  }
}
