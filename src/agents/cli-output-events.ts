import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  createReasoningTagTextPartitioner,
  scanReasoningTags,
  type ReasoningTagTextDelta,
} from "../../packages/markdown-core/src/reasoning-tags.js";
import type { CliBackendConfig, CliBackendParsedJsonlEvent } from "../plugins/cli-backend.types.js";
import type {
  CliNativeReply,
  CliOutput,
  CliStreamingDelta,
  CliThinkingDelta,
  CliThinkingProgress,
  CliToolInputDelta,
  CliToolResultDelta,
  CliToolUseStartDelta,
  CliUsage,
} from "./cli-output-contracts.js";
import {
  isClaudeStreamJsonDialect,
  isClaudeSubagentRecord,
  isClaudeSyntheticNoResponse,
  isClaudeToolResultBlockType,
  isClaudeToolUseBlockType,
  isGeminiStreamJsonDialect,
  pickCliResumeCheckpointId,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
import {
  updateLiveEditDiffProgressFromInput,
  type LiveEditDiffProgressState,
} from "./embedded-agent-live-edit-diff.js";

type PendingToolUse = Pick<CliToolUseStartDelta, "toolCallId" | "name" | "kind"> & {
  inputJsonParts: string[];
  inputJsonLength: number;
  /**
   * Complete input carried on `content_block_start`. Some CLI backends send the
   * whole tool input there and never emit `input_json_delta` chunks, so without
   * this the start event reports empty args and the later complete copy is
   * dropped by the tool-start dedup in `emitToolStartOnce`.
   */
  blockInput?: Record<string, unknown>;
};

type ToolUseTracker = ReturnType<typeof createToolUseTracker>;

export function createToolUseTracker() {
  return {
    pendingByIndex: new Map<number, PendingToolUse>(),
    inputProgressById: new Map<string, LiveEditDiffProgressState>(),
    startedTools: new Map<string, { name: string; nativeAssistantId?: string }>(),
    resultDeliveredIds: new Set<string>(),
  };
}

function emitToolStartOnce(
  tracker: ToolUseTracker,
  toolCallId: string,
  name: string,
  kind: CliToolUseStartDelta["kind"],
  args: Record<string, unknown>,
  onToolUseStart?: (delta: CliToolUseStartDelta) => void,
  nativeAssistantId?: string,
): void {
  tracker.inputProgressById.delete(toolCallId);
  // The streamed start can precede the assistant record that owns the call's UUID.
  const started = tracker.startedTools.get(toolCallId);
  if (started) {
    if (nativeAssistantId) {
      started.nativeAssistantId = nativeAssistantId;
    }
    return;
  }
  tracker.startedTools.set(toolCallId, { name, nativeAssistantId });
  onToolUseStart?.({ toolCallId, name, kind, args });
}

function emitToolResultOnce(
  tracker: ToolUseTracker,
  toolCallId: string,
  isError: boolean,
  result: unknown,
  onToolResult?: (delta: CliToolResultDelta) => void,
  resultRecord?: { name?: string; nativeResultId?: string },
): void {
  // Tool results can arrive as assistant result blocks or echoed user tool_result blocks.
  if (tracker.resultDeliveredIds.has(toolCallId)) {
    return;
  }
  tracker.resultDeliveredIds.add(toolCallId);
  const started = tracker.startedTools.get(toolCallId);
  onToolResult?.({
    toolCallId,
    name: resultRecord?.name || started?.name || "",
    ...(resultRecord?.nativeResultId
      ? {
          nativeCheckpoint: {
            resultId: resultRecord.nativeResultId,
            assistantId: started?.nativeAssistantId,
          },
        }
      : {}),
    isError,
    result,
  });
}

export type CliEventProjectionState = {
  assistantText: string;
  customThinkingText: string;
  sessionId?: string;
  usage?: CliUsage;
  output: CliOutput | null;
  sawCustomJsonlEvent: boolean;
};

export function projectCliBackendEvent(params: {
  event: CliBackendParsedJsonlEvent;
  state: CliEventProjectionState;
  texts: string[];
  toolTracker: ToolUseTracker;
  onAssistantDelta: (delta: CliStreamingDelta) => void;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onDisplayToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onDisplayToolResult?: (delta: CliToolResultDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
  onSessionId?: (sessionId: string) => void;
  onUsage?: (usage: CliUsage, terminal: boolean) => void;
}): void {
  const { event, state } = params;
  if (state.output?.errorText && event.kind !== "sessionId" && event.kind !== "result") {
    return;
  }
  state.sawCustomJsonlEvent = true;
  const observeSessionId = (sessionId: string | undefined) => {
    if (sessionId && sessionId !== state.sessionId) {
      state.sessionId = sessionId;
      params.onSessionId?.(sessionId);
    }
  };
  if (event.kind === "sessionId") {
    observeSessionId(event.sessionId.trim());
    if (state.output) {
      state.output = { ...state.output, sessionId: state.sessionId };
    }
    return;
  }
  if (event.kind === "text") {
    if (!event.text) {
      return;
    }
    state.assistantText += event.text;
    params.onAssistantDelta({
      text: state.assistantText,
      delta: event.text,
      sessionId: state.sessionId,
      usage: state.usage,
    });
    return;
  }
  if (event.kind === "thinking") {
    if (!event.text || !params.onThinkingDelta) {
      return;
    }
    state.customThinkingText += event.text;
    params.onThinkingDelta({
      text: state.customThinkingText,
      delta: event.text,
      isReasoningSnapshot: true,
      modelProgress: true,
    });
    return;
  }
  if (event.kind === "toolStart") {
    emitToolStartOnce(
      params.toolTracker,
      event.toolCallId,
      event.name,
      "tool_use",
      event.args ?? {},
      params.onDisplayToolUseStart ?? params.onToolUseStart,
    );
    return;
  }
  if (event.kind === "toolResult") {
    emitToolResultOnce(
      params.toolTracker,
      event.toolCallId,
      event.isError === true,
      event.result,
      params.onDisplayToolResult ?? params.onToolResult,
      { name: event.name },
    );
    return;
  }
  observeSessionId(event.sessionId?.trim());
  if (event.usage) {
    state.usage = event.usage;
    params.onUsage?.(event.usage, true);
  }
  const existingErrorText = state.output?.errorText;
  // Stop at the authoritative winner before composing fallback transcripts.
  const resultText =
    (!existingErrorText && event.text?.trim()) ||
    state.output?.text.trim() ||
    params.texts.join("\n").trim() ||
    state.assistantText.trim();
  const errorText = existingErrorText || event.errorText;
  state.output = {
    ...state.output,
    text: resultText,
    sessionId: state.sessionId,
    usage: state.usage,
    ...(errorText ? { errorText } : {}),
  };
}

export function projectCliTaggedReasoning(params: {
  deltas: readonly ReasoningTagTextDelta[];
  currentText: string;
  hasNativeThinking: boolean;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onVisibleText: (text: string) => void;
}): string {
  let text = params.currentText;
  for (const delta of params.deltas) {
    if (delta.kind === "text") {
      params.onVisibleText(delta.text);
      continue;
    }
    text += delta.text;
    if (!params.hasNativeThinking) {
      params.onThinkingDelta?.({
        text,
        delta: delta.text,
        isReasoningSnapshot: true,
        modelProgress: true,
      });
    }
  }
  return text;
}

function isClaudeAssistantToolResultBlockType(type: unknown): boolean {
  return isClaudeToolResultBlockType(type) && type !== "tool_result";
}

function isClaudeToolResultError(content: unknown): boolean {
  return isRecord(content) && typeof content.type === "string" && content.type.endsWith("_error");
}

function emitClaudeToolResultBlock(
  tracker: ToolUseTracker,
  block: Record<string, unknown>,
  onToolResult: ((delta: CliToolResultDelta) => void) | undefined,
  nativeResultId?: string,
): void {
  const toolCallId = typeof block.tool_use_id === "string" ? block.tool_use_id.trim() : "";
  if (toolCallId) {
    emitToolResultOnce(
      tracker,
      toolCallId,
      block.is_error === true ||
        (block.type !== "tool_result" && isClaudeToolResultError(block.content)),
      block.content,
      onToolResult,
      { nativeResultId },
    );
  }
}

export function dispatchClaudeCliStreamingToolEvent(params: {
  backend: CliBackendConfig;
  providerId: string;
  parsed: Record<string, unknown>;
  tracker: ToolUseTracker;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolInputDelta?: (delta: CliToolInputDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
}): void {
  if (!supportsCliJsonlToolEvents(params) || isClaudeSubagentRecord(params.parsed)) {
    return;
  }
  const tracker = params.tracker;

  if (params.parsed.type === "stream_event" && isRecord(params.parsed.event)) {
    const event = params.parsed.event;
    if (
      event.type === "content_block_start" &&
      typeof event.index === "number" &&
      isRecord(event.content_block)
    ) {
      const block = event.content_block;
      const previous = tracker.pendingByIndex.get(event.index);
      tracker.pendingByIndex.delete(event.index);
      const nextToolCallId = typeof block.id === "string" ? block.id.trim() : "";
      if (previous && previous.toolCallId !== nextToolCallId) {
        tracker.inputProgressById.delete(previous.toolCallId);
      }
      if (isClaudeToolUseBlockType(block.type)) {
        const toolCallId = typeof block.id === "string" ? block.id.trim() : "";
        const name = typeof block.name === "string" ? block.name.trim() : "";
        if (toolCallId && name) {
          tracker.pendingByIndex.set(event.index, {
            toolCallId,
            name,
            kind: block.type,
            inputJsonParts: [],
            inputJsonLength: 0,
            ...(isRecord(block.input) ? { blockInput: block.input } : {}),
          });
        }
      } else if (isClaudeAssistantToolResultBlockType(block.type)) {
        emitClaudeToolResultBlock(tracker, block, params.onToolResult);
      }
      return;
    }
    if (
      event.type === "content_block_delta" &&
      typeof event.index === "number" &&
      isRecord(event.delta)
    ) {
      if (event.delta.type === "input_json_delta" && typeof event.delta.partial_json === "string") {
        const pending = tracker.pendingByIndex.get(event.index);
        if (pending) {
          pending.inputJsonParts.push(event.delta.partial_json);
          pending.inputJsonLength += event.delta.partial_json.length;
          if (params.onToolInputDelta && !tracker.startedTools.has(pending.toolCallId)) {
            const progress = updateLiveEditDiffProgressFromInput(tracker.inputProgressById, {
              toolCallId: pending.toolCallId,
              name: pending.name,
              partialJsonLength: pending.inputJsonLength,
              readPartialJson: () => pending.inputJsonParts.join(""),
            });
            if (progress) {
              params.onToolInputDelta(progress);
            }
          }
        }
      }
      return;
    }
    if (event.type === "content_block_stop" && typeof event.index === "number") {
      const pending = tracker.pendingByIndex.get(event.index);
      tracker.pendingByIndex.delete(event.index);
      if (pending) {
        // Delta presence, not key count, decides the winner: a no-argument call
        // arrives as an explicit `{}` delta, so keying on key count would let the
        // start snapshot overwrite it.
        const args =
          pending.inputJsonParts.length > 0
            ? (safeParseJsonRecord(pending.inputJsonParts.join("")) ?? {})
            : (pending.blockInput ?? {});
        emitToolStartOnce(
          tracker,
          pending.toolCallId,
          pending.name,
          pending.kind,
          args,
          params.onToolUseStart,
        );
      }
      return;
    }
    return;
  }

  const assistant = params.parsed.type === "assistant";
  if ((assistant || params.parsed.type === "user") && isRecord(params.parsed.message)) {
    const message = params.parsed.message;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!isRecord(block)) {
        continue;
      }
      if (assistant && isClaudeToolUseBlockType(block.type)) {
        const toolCallId = typeof block.id === "string" ? block.id.trim() : "";
        const name = typeof block.name === "string" ? block.name.trim() : "";
        if (toolCallId && name) {
          const args = isRecord(block.input) ? block.input : {};
          emitToolStartOnce(
            tracker,
            toolCallId,
            name,
            block.type,
            args,
            params.onToolUseStart,
            pickCliResumeCheckpointId(params),
          );
        }
      } else if (
        assistant ? isClaudeAssistantToolResultBlockType(block.type) : block.type === "tool_result"
      ) {
        emitClaudeToolResultBlock(
          tracker,
          block,
          params.onToolResult,
          !assistant && isClaudeStreamJsonDialect(params)
            ? normalizeOptionalString(params.parsed.uuid)
            : undefined,
        );
      }
    }
  }
}

export type ThinkingTracker = {
  currentMessageId?: string;
  // Thinking text already streamed via thinking_delta, keyed by the Anthropic
  // content-block index. Snapshot frames repeat streamed thinking, so each block
  // is deduped against its own index; a single global concatenation misfires
  // once a message carries more than one thinking block (re-emits or reorders).
  streamedByIndex: Map<number, string>;
  highestStreamedIndex: number;
  // Full thinking already emitted for the message in block order. The callback
  // contract exposes this as the running snapshot text for downstream coalescing,
  // so it stays a message-level concatenation, not a per-index value.
  emittedText: string;
  currentSyntheticBlockIndex?: number;
  nextSyntheticBlockIndex: number;
  progressTokens: number;
};

function resetThinkingTrackerForMessage(
  tracker: ThinkingTracker,
  messageId: string | undefined,
): void {
  if (messageId && messageId === tracker.currentMessageId) {
    return;
  }
  if (messageId && tracker.currentMessageId === undefined) {
    tracker.currentMessageId = messageId;
    return;
  }
  // Anthropic content-block indexes restart at 0 for each message, so a prior
  // tool-round message's per-index thinking must not bleed into the next one.
  tracker.streamedByIndex.clear();
  tracker.highestStreamedIndex = Number.NEGATIVE_INFINITY;
  tracker.emittedText = "";
  tracker.currentSyntheticBlockIndex = undefined;
  tracker.nextSyntheticBlockIndex = 0;
  tracker.progressTokens = 0;
  tracker.currentMessageId = messageId;
}

function resolveClaudeContentBlockIndex(tracker: ThinkingTracker, index: unknown): number | null {
  if (typeof index === "number") {
    tracker.nextSyntheticBlockIndex = Math.max(tracker.nextSyntheticBlockIndex, index + 1);
    return index;
  }
  if (index !== undefined) {
    return null;
  }
  return tracker.currentSyntheticBlockIndex ?? null;
}

function assembleThinkingTextByIndex(streamedByIndex: Map<number, string>): string {
  return [...streamedByIndex.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join("");
}

export function dispatchClaudeCliThinking(params: {
  backend: CliBackendConfig;
  providerId: string;
  parsed: Record<string, unknown>;
  tracker: ThinkingTracker;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onThinkingProgress?: (progress: CliThinkingProgress) => void;
}): void {
  if (!supportsCliJsonlToolEvents(params) || isClaudeSubagentRecord(params.parsed)) {
    return;
  }
  const tracker = params.tracker;

  if (params.parsed.type === "stream_event" && isRecord(params.parsed.event)) {
    const event = params.parsed.event;
    if (event.type === "message_start") {
      const message = isRecord(event.message) ? event.message : undefined;
      resetThinkingTrackerForMessage(
        tracker,
        typeof message?.id === "string" ? message.id : undefined,
      );
      return;
    }
    if (event.type === "content_block_start") {
      const index = event.index;
      tracker.currentSyntheticBlockIndex =
        index === undefined
          ? tracker.nextSyntheticBlockIndex++
          : (resolveClaudeContentBlockIndex(tracker, index) ?? undefined);
      return;
    }
    if (event.type === "content_block_stop") {
      tracker.currentSyntheticBlockIndex = undefined;
      return;
    }
    if (event.type !== "content_block_delta" || !isRecord(event.delta)) {
      return;
    }
    // Thinking state is per content-block; when the CLI omits indexes, the
    // surrounding block start/stop stream supplies the ordering slot.
    const blockIndex = resolveClaudeContentBlockIndex(tracker, event.index);
    if (blockIndex === null) {
      return;
    }
    const delta = event.delta;
    const progressTokensDelta =
      delta.type === "thinking_delta" && delta.thinking === ""
        ? asPositiveFiniteNumber(delta.estimated_tokens)
        : undefined;
    const onThinkingProgress = params.onThinkingProgress;
    if (progressTokensDelta !== undefined && onThinkingProgress) {
      tracker.progressTokens += progressTokensDelta;
      onThinkingProgress({ progressTokens: tracker.progressTokens, modelProgress: true });
      return;
    }
    // signature_delta carries opaque continuation material; the Claude CLI owns
    // its own session transcript, so it never enters the thinking text lane.
    if (event.delta.type !== "thinking_delta" || typeof event.delta.thinking !== "string") {
      return;
    }
    if (!event.delta.thinking || !params.onThinkingDelta) {
      return;
    }
    const streamed = tracker.streamedByIndex.get(blockIndex) ?? "";
    const thinking = event.delta.thinking;
    const onThinkingDelta = params.onThinkingDelta;
    const appendToAggregate = blockIndex >= tracker.highestStreamedIndex;
    tracker.streamedByIndex.set(blockIndex, `${streamed}${thinking}`);
    tracker.highestStreamedIndex = Math.max(tracker.highestStreamedIndex, blockIndex);
    tracker.emittedText = appendToAggregate
      ? `${tracker.emittedText}${thinking}`
      : assembleThinkingTextByIndex(tracker.streamedByIndex);
    onThinkingDelta({
      text: tracker.emittedText,
      delta: thinking,
      isReasoningSnapshot: true,
      modelProgress: true,
    });
    return;
  }

  if (params.parsed.type === "assistant" && isRecord(params.parsed.message)) {
    resetThinkingTrackerForMessage(
      tracker,
      typeof params.parsed.message.id === "string" ? params.parsed.message.id : undefined,
    );
    const content = Array.isArray(params.parsed.message.content)
      ? params.parsed.message.content
      : [];
    // Claude Code replays each finished block as a one-block record before that
    // block's content_block_stop, so the open stream block identifies it; its
    // position in the record is always 0.
    const openBlockIndex = content.length === 1 ? tracker.currentSyntheticBlockIndex : undefined;
    for (const [position, block] of content.entries()) {
      const index = openBlockIndex ?? position;
      // redacted_thinking blocks are opaque provider material with no text lane.
      if (!isRecord(block) || block.type !== "thinking" || typeof block.thinking !== "string") {
        continue;
      }
      if (!params.onThinkingDelta) {
        continue;
      }
      const previous = tracker.streamedByIndex.get(index) ?? "";
      // Treat prefix snapshots defensively as replays: keep the fuller display so
      // replaying it afterward cannot manufacture new progress.
      if (previous.startsWith(block.thinking)) {
        continue;
      }
      tracker.streamedByIndex.set(index, block.thinking);
      tracker.highestStreamedIndex = Math.max(tracker.highestStreamedIndex, index);
      const text = assembleThinkingTextByIndex(tracker.streamedByIndex);
      if (text === tracker.emittedText) {
        continue;
      }
      tracker.emittedText = text;
      params.onThinkingDelta({
        text,
        delta: block.thinking,
        isReasoningSnapshot: true,
        modelProgress: true,
      });
    }
  }
}

export function dispatchGeminiCliStreamingToolEvent(
  params: Omit<Parameters<typeof dispatchClaudeCliStreamingToolEvent>[0], "onToolInputDelta">,
): void {
  if (!isGeminiStreamJsonDialect(params)) {
    return;
  }
  if (params.parsed.type === "tool_use") {
    const toolCallId =
      typeof params.parsed.tool_id === "string" ? params.parsed.tool_id.trim() : "";
    const name = typeof params.parsed.tool_name === "string" ? params.parsed.tool_name.trim() : "";
    if (!toolCallId || !name) {
      return;
    }
    const args = isRecord(params.parsed.parameters) ? params.parsed.parameters : {};
    emitToolStartOnce(params.tracker, toolCallId, name, "tool_use", args, params.onToolUseStart);
    return;
  }
  if (params.parsed.type === "tool_result") {
    const toolCallId =
      typeof params.parsed.tool_id === "string" ? params.parsed.tool_id.trim() : "";
    if (!toolCallId) {
      return;
    }
    const result =
      params.parsed.status === "error" && isRecord(params.parsed.error)
        ? params.parsed.error
        : params.parsed.output;
    emitToolResultOnce(
      params.tracker,
      toolCallId,
      params.parsed.status === "error",
      result,
      params.onToolResult,
    );
  }
}

export function partitionLeadingTaggedReasoning(
  text: string,
  final: boolean,
):
  | { pending: true; openWithoutPendingTag: boolean }
  | { pending: false; reasoningText: string; visibleText: string } {
  const first = text.search(/\S/u);
  if (first === -1) {
    return final
      ? { pending: false, reasoningText: "", visibleText: text }
      : { pending: true, openWithoutPendingTag: false };
  }
  if (text.charAt(first) !== "<") {
    return { pending: false, reasoningText: "", visibleText: text };
  }

  const scan = scanReasoningTags(text, final);
  let depth = 0;
  let end = -1;
  for (const tag of scan.tags) {
    if (depth === 0) {
      const expectedStart = end === -1 ? first : end;
      if (text.slice(expectedStart, tag.index).trim() || tag.isClose || tag.isSelfClosing) {
        break;
      }
    }
    depth += tag.isClose ? -1 : tag.isSelfClosing ? 0 : 1;
    if (depth === 0 && tag.isClose) {
      end = tag.index + tag.text.length;
    }
  }

  const pendingTagAfterBlock =
    end !== -1 && scan.pendingStart !== undefined && !text.slice(end, scan.pendingStart).trim();
  if (end === -1) {
    const pendingLeadingTag =
      scan.pendingStart !== undefined && !text.slice(first, scan.pendingStart).trim();
    return !final && (depth > 0 || pendingLeadingTag)
      ? { pending: true, openWithoutPendingTag: depth > 0 && scan.pendingStart === undefined }
      : { pending: false, reasoningText: "", visibleText: text };
  }
  if (!final && (depth > 0 || pendingTagAfterBlock || !text.slice(end).trim())) {
    return { pending: true, openWithoutPendingTag: depth > 0 && scan.pendingStart === undefined };
  }

  const partitioner = createReasoningTagTextPartitioner();
  const deltas = [...partitioner.pushVisible(text.slice(0, end)), ...partitioner.flush()];
  const reasoningText = deltas
    .filter((delta) => delta.kind === "thinking")
    .map((delta) => delta.text)
    .join("");
  return reasoningText
    ? { pending: false, reasoningText, visibleText: text.slice(end) }
    : { pending: false, reasoningText: "", visibleText: text };
}

/** Visible text after leading tagged reasoning; empty while that reasoning is unterminated. */
export function claudeVisibleText(text: string): string {
  const visible = partitionLeadingTaggedReasoning(text, true);
  return visible.pending ? "" : visible.visibleText.trim();
}

/**
 * One completed Claude assistant record as a native reply. Thinking, tool blocks and the
 * synthetic no-response record are excluded. The record's own time keeps its canonical copy
 * at the native position between the tool records around it.
 */
export function claudeNativeReply(
  record: Record<string, unknown>,
  cliSessionId: string,
  externalId: string,
): CliNativeReply | undefined {
  const content = isRecord(record.message) ? record.message.content : undefined;
  const text =
    Array.isArray(content) && !isClaudeSyntheticNoResponse(record)
      ? claudeVisibleText(
          content
            .flatMap((block) =>
              isRecord(block) && block.type === "text" && typeof block.text === "string"
                ? [block.text]
                : [],
            )
            .join(""),
        )
      : "";
  const recordedAt =
    typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  return text
    ? {
        text,
        cliSessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
      }
    : undefined;
}

export function createLeadingTaggedReasoningRouter() {
  let pending = "";
  let settled = false;
  let openWithoutPendingTag = false;
  const consume = (chunk: string, final: boolean): ReasoningTagTextDelta[] => {
    if (settled) {
      return chunk ? [{ kind: "text", text: chunk }] : [];
    }
    pending += chunk;
    // Without an unfinished tag, only '<' can change the open lexical block.
    if (!final && openWithoutPendingTag && !chunk.includes("<")) {
      return [];
    }
    const result = partitionLeadingTaggedReasoning(pending, final);
    if (result.pending) {
      openWithoutPendingTag = result.openWithoutPendingTag;
      return [];
    }
    settled = true;
    pending = "";
    return [
      ...(result.reasoningText
        ? ([{ kind: "thinking", text: result.reasoningText }] as const)
        : []),
      ...(result.visibleText ? ([{ kind: "text", text: result.visibleText }] as const) : []),
    ];
  };
  return {
    push: (chunk: string) => consume(chunk, false),
    finish: () => consume("", true),
  };
}
