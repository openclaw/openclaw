import { randomUUID } from "node:crypto";
import { copyAssistantEventTimes, getAssistantEventTimes } from "@openclaw/llm-core/event-stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { mapAssistantMessageStream } from "../../../llm/utils/stream-wrapper.js";
import type { StreamFn } from "../../runtime/index.js";
import { replayToolCallIdBase, type ToolCallIdMode } from "../../tool-call-id.js";
import { normalizeToolPolicyName } from "../../tool-policy.js";
import { isRunnerToolCallBlock } from "./attempt-tool-call-block-type.js";
import {
  findDeclaredTool,
  resolveToolCallName,
  type ToolCallGuard,
} from "./attempt-tool-call-name-resolution.js";
import { wrapStreamObjectEvents } from "./stream-wrapper.js";

type UnknownToolLoopGuardState = {
  lastUnknownToolName?: string;
  count: number;
  countedMessages: WeakSet<object>;
};
type ToolCallMessageState =
  | undefined
  | { kind: "allowed" }
  | { kind: "incomplete" }
  | { kind: "malformed" }
  | { kind: "unknown"; toolName: string };

function rewriteUnknownToolLoopMessage(message: unknown, toolName?: string): void {
  if (!message || typeof message !== "object") {
    return;
  }
  (message as { content?: unknown }).content = [
    {
      type: "text",
      text:
        toolName === undefined
          ? "The model didn’t name a tool, so the tool call couldn’t run."
          : `The tool “${toolName}” isn’t available in this session.`,
    },
  ];
}

export function wrapStreamFnTrimToolCallNames(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  guardOptions?: ToolCallGuard & { unknownToolThreshold?: number },
  replayToolCallIdMode?: ToolCallIdMode,
): StreamFn {
  const replayId = (id: string) =>
    replayToolCallIdMode ? replayToolCallIdBase(id, replayToolCallIdMode) : id;
  const unknownToolGuardState: UnknownToolLoopGuardState = {
    count: 0,
    countedMessages: new WeakSet<object>(),
  };
  const seenToolCallIds = new Set<string>();
  return (model, context, streamOptions) => {
    for (const message of context.messages ?? []) {
      if (message.role !== "assistant") {
        continue;
      }
      for (const block of message.content) {
        if (isRunnerToolCallBlock(block) && typeof block.id === "string" && block.id.trim()) {
          seenToolCallIds.add(replayId(block.id.trim()));
        }
      }
    }
    const earlierToolCallIds = new Set(seenToolCallIds);
    return mapAssistantMessageStream(baseFn(model, context, streamOptions), (stream) => {
      const threshold = guardOptions?.unknownToolThreshold;
      const state = unknownToolGuardState;
      const fallbackIdByContentIndex: string[] = [];
      type Identity = { id?: unknown; name?: unknown };
      const transitions = new WeakMap<object, { from: Identity[]; to: Identity }>();
      const rewrite = (block: Identity, field: "id" | "name", value: string) => {
        const prior = transitions.get(block);
        const from =
          prior && prior.to.id === block.id && prior.to.name === block.name ? prior.from : [];
        from.push({ id: block.id, name: block.name });
        block[field] = value;
        transitions.set(block, { from, to: { id: block.id, name: block.name } });
      };
      let streamAttemptAlreadyCounted = false;
      const normalize = (message: unknown): ToolCallMessageState => {
        if (!message || typeof message !== "object") {
          return undefined;
        }
        const content = (message as { content?: unknown }).content;
        if (!Array.isArray(content)) {
          return undefined;
        }

        let usedIds: Set<string> | undefined;
        let unknownToolName: string | undefined;
        let sawAllowedToolCall = false;
        let sawIncompleteToolCall = false;
        let sawBlankStringToolCall = false;
        const hasAllowedToolNames = allowedToolNames !== undefined;
        for (const block of content) {
          if (!isRunnerToolCallBlock(block)) {
            continue;
          }
          usedIds ??= new Set<string>();
          const rawId = typeof block.id === "string" ? block.id : undefined;
          const requested = typeof block.name === "string" ? block.name.trim() : "";
          const declared = findDeclaredTool(requested, context.tools, guardOptions);
          const normalized = declared
            ? declared.callable
              ? declared.name
              : requested
            : resolveToolCallName(
                requested,
                allowedToolNames,
                rawId,
                false,
                guardOptions?.reservedToolNames,
              );
          if (normalized && normalized !== block.name) {
            rewrite(block, "name", normalized);
          }
          const trimmedId = rawId?.trim();
          if (trimmedId) {
            usedIds.add(replayId(trimmedId));
          }

          if (!normalized) {
            if (typeof block.name === "string") {
              sawBlankStringToolCall = true;
            } else {
              sawIncompleteToolCall = true;
            }
            continue;
          }
          if (!hasAllowedToolNames) {
            continue;
          }
          if (declared?.callable ?? allowedToolNames.has(normalized)) {
            sawAllowedToolCall = true;
            continue;
          }
          const normalizedUnknownToolName = normalizeToolPolicyName(normalized);
          if (!unknownToolName) {
            unknownToolName = normalizedUnknownToolName;
          } else if (unknownToolName !== normalizedUnknownToolName) {
            sawIncompleteToolCall = true;
          }
        }
        if (!usedIds) {
          return undefined;
        }

        const assignedIds = new Set<string>();
        for (const [contentIndex, block] of content.entries()) {
          if (!isRunnerToolCallBlock(block)) {
            continue;
          }
          const trimmedId = typeof block.id === "string" ? block.id.trim() : "";
          const trimmedReplayId = trimmedId && replayId(trimmedId);
          if (
            trimmedReplayId &&
            !earlierToolCallIds.has(trimmedReplayId) &&
            !assignedIds.has(trimmedReplayId)
          ) {
            if (block.id !== trimmedId) {
              rewrite(block, "id", trimmedId);
            }
            assignedIds.add(trimmedReplayId);
            continue;
          }

          let fallbackId = fallbackIdByContentIndex[contentIndex];
          while (
            !fallbackId ||
            earlierToolCallIds.has(replayId(fallbackId)) ||
            usedIds.has(replayId(fallbackId)) ||
            assignedIds.has(replayId(fallbackId))
          ) {
            fallbackId = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
          }
          fallbackIdByContentIndex[contentIndex] = fallbackId;
          rewrite(block, "id", fallbackId);
          usedIds.add(replayId(fallbackId));
          assignedIds.add(replayId(fallbackId));
        }
        for (const id of assignedIds) {
          seenToolCallIds.add(id);
        }

        if (!hasAllowedToolNames) {
          return sawBlankStringToolCall ? { kind: "malformed" } : undefined;
        }
        if (sawAllowedToolCall) {
          return { kind: "allowed" };
        }
        if (sawBlankStringToolCall && !sawIncompleteToolCall && unknownToolName === undefined) {
          return { kind: "malformed" };
        }
        if (sawIncompleteToolCall) {
          return { kind: "incomplete" };
        }
        return unknownToolName
          ? { kind: "unknown", toolName: unknownToolName }
          : { kind: "incomplete" };
      };
      const guard = (
        message: unknown,
        toolCallState: ToolCallMessageState,
        projection: "partial" | "message" | "result",
      ): boolean => {
        const countAttempt = projection !== "partial" && !streamAttemptAlreadyCounted;
        if (toolCallState?.kind === "allowed") {
          if (projection !== "partial") {
            state.lastUnknownToolName = undefined;
            state.count = 0;
          }
          return false;
        }
        if (toolCallState?.kind === "malformed") {
          if (projection === "result") {
            rewriteUnknownToolLoopMessage(message);
            return true;
          }
          return false;
        }
        if (threshold === undefined || threshold <= 0) {
          return false;
        }
        if (toolCallState?.kind !== "unknown") {
          if (countAttempt && projection === "result") {
            state.lastUnknownToolName = undefined;
            state.count = 0;
          }
          return false;
        }
        const unknownToolName = toolCallState.toolName;

        const countableMessage = message && typeof message === "object" ? message : undefined;
        if (countAttempt && !(countableMessage && state.countedMessages.has(countableMessage))) {
          if (countableMessage) {
            state.countedMessages.add(countableMessage);
          }
          state.count = state.lastUnknownToolName === unknownToolName ? state.count + 1 : 1;
          state.lastUnknownToolName = unknownToolName;
        }

        if (state.lastUnknownToolName === unknownToolName && state.count > threshold) {
          rewriteUnknownToolLoopMessage(message, unknownToolName);
        }
        return countAttempt;
      };
      const originalResult = stream.result.bind(stream);
      stream.result = async () => {
        const message = await originalResult();
        guard(message, normalize(message), "result");
        return message;
      };

      wrapStreamObjectEvents(stream, (event) => {
        const partialState = normalize(event.partial);
        const messageState = normalize(event.message);
        const captured = getAssistantEventTimes(event)?.toolPreview;
        if (
          captured &&
          typeof event.contentIndex === "number" &&
          isRecord(event.partial) &&
          Array.isArray(event.partial.content)
        ) {
          const block: unknown = event.partial.content[event.contentIndex];
          if (
            isRunnerToolCallBlock(block) &&
            typeof block.id === "string" &&
            typeof block.name === "string"
          ) {
            const change = transitions.get(block);
            if (
              change &&
              change.from.some((from) => from.id === captured.id && from.name === captured.name) &&
              change.to.id === block.id &&
              change.to.name === block.name
            ) {
              const { id, name } = block;
              copyAssistantEventTimes(event, event, false, (tool) => {
                tool.id = id;
                tool.name = name;
              });
            }
          }
        }
        if (event.message && typeof event.message === "object") {
          const countedStreamAttempt = guard(event.message, messageState, "message");
          streamAttemptAlreadyCounted ||= countedStreamAttempt;
        }
        if (event.partial !== event.message) {
          guard(event.partial, partialState, "partial");
        }
      });

      return stream;
    });
  };
}
