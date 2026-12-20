import { randomUUID } from "node:crypto";
import { sha256HexPrefixCore } from "../../../infra/crypto-digest.js";
import { mapAssistantMessageStream } from "../../../llm/utils/stream-wrapper.js";
import type { AgentMessage, StreamFn } from "../../runtime/index.js";
import { sanitizeToolCallId } from "../../tool-call-id.js";
import { normalizeToolPolicyName } from "../../tool-policy.js";
import { isRunnerToolCallBlock } from "./attempt-tool-call-block-type.js";
import {
  findDeclaredTool,
  resolveToolCallName,
  type ToolCallGuard,
} from "./attempt-tool-call-name-resolution.js";
import { sanitizeReplayToolCallIdsForStream } from "./attempt-tool-call-replay-sanitization.js";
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
  guardOptions?: ToolCallGuard & {
    unknownToolThreshold?: number;
    replayToolCallIds?: Omit<
      Parameters<typeof sanitizeReplayToolCallIdsForStream>[0],
      "messages" | "preserveReplaySafeThinkingToolCallIds"
    >;
  },
): StreamFn {
  const unknownToolGuardState: UnknownToolLoopGuardState = {
    count: 0,
    countedMessages: new WeakSet<object>(),
  };
  const seenToolCallIds = new Set<string>();
  const replayIds = guardOptions?.replayToolCallIds;
  return (model, context, streamOptions) => {
    for (const message of context.messages ?? []) {
      if (message.role !== "assistant") {
        continue;
      }
      for (const block of message.content) {
        if (isRunnerToolCallBlock(block) && typeof block.id === "string" && block.id.trim()) {
          seenToolCallIds.add(block.id.trim());
        }
      }
    }
    // Replayed history may store ids in their sanitized form; a raw id that collides
    // with one in the route's replay representation would otherwise get two outgoing ids.
    if (replayIds) {
      for (const id of sanitizeReplayToolCallIdsForStream({
        messages: (context.messages ?? []) as unknown as AgentMessage[],
        mode: replayIds.mode,
        allowedToolNames: replayIds.allowedToolNames,
        preserveNativeAnthropicToolUseIds: replayIds.preserveNativeAnthropicToolUseIds,
        duplicateToolCallIdStyle: replayIds.duplicateToolCallIdStyle,
        repairToolUseResultPairing: replayIds.repairToolUseResultPairing,
      }) as unknown as Array<{ role?: string; content?: unknown }>) {
        if (id.role !== "assistant" || !Array.isArray(id.content)) {
          continue;
        }
        for (const block of id.content) {
          if (isRunnerToolCallBlock(block) && typeof block.id === "string" && block.id.trim()) {
            seenToolCallIds.add(block.id.trim());
          }
        }
      }
    }
    const earlierToolCallIds = new Set(seenToolCallIds);
    return mapAssistantMessageStream(baseFn(model, context, streamOptions), (stream) => {
      const threshold = guardOptions?.unknownToolThreshold;
      const state = unknownToolGuardState;
      const fallbackIdByContentIndex: string[] = [];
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
            block.name = normalized;
          }
          const trimmedId = rawId?.trim();
          if (trimmedId) {
            usedIds.add(trimmedId);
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
          // A reused id is judged in the route's replay form: the provider sees the
          // sanitized id, so a raw id that sanitizes onto a replayed id is a duplicate.
          const replayId = replayIds ? sanitizeToolCallId(trimmedId, replayIds.mode) : trimmedId;
          if (trimmedId && !earlierToolCallIds.has(replayId) && !assignedIds.has(replayId)) {
            if (block.id !== trimmedId) {
              block.id = trimmedId;
            }
            assignedIds.add(trimmedId);
            continue;
          }

          let fallbackId = fallbackIdByContentIndex[contentIndex];
          let attempt = 0;
          while (
            !fallbackId ||
            earlierToolCallIds.has(fallbackId) ||
            usedIds.has(fallbackId) ||
            assignedIds.has(fallbackId)
          ) {
            // A reused id needs the same fresh id whether it arrives live or after reload,
            // so derive it from the raw id instead of a random value.
            fallbackId =
              replayIds && trimmedId
                ? `call_${sha256HexPrefixCore(`${trimmedId}:reused:${attempt}`, 24)}`
                : `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
            attempt += 1;
          }
          fallbackIdByContentIndex[contentIndex] = fallbackId;
          block.id = fallbackId;
          usedIds.add(fallbackId);
          assignedIds.add(fallbackId);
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
