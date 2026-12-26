import {
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChatItem, ChatStreamSegment } from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import {
  insertionIndexesForBounds,
  type ChatProjection,
  type TurnInsertionBounds,
} from "./chat-thread-items.ts";
import { chatItemStartsUserTurn, isInterSessionMessage } from "./chat-turn-boundary.ts";
import { knownStreamCausalInterval, persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { readLiveTerminalRunId } from "./terminal-message-identity.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";

export function transcriptRunId(message: unknown): string | undefined {
  const identity = readSessionMessageIdentity(message);
  if (identity?.runId) {
    return identity.runId;
  }
  const record = asRecord(message);
  return (
    readLiveTerminalRunId(message) ??
    normalizeOptionalString(record?.runId) ??
    normalizeOptionalString(asRecord(record?.openclawStreamFallback)?.runId)
  );
}

export function createCompactionRunLookup(
  messages: readonly unknown[],
  activeRunId?: string | null,
) {
  const runs = new Set([activeRunId]);
  for (const message of messages) {
    const rawRole = asRecord(message)?.role;
    const role = typeof rawRole === "string" ? normalizeRoleForGrouping(rawRole) : undefined;
    if (role === "assistant" || role === "tool") {
      runs.add(transcriptRunId(message));
    }
  }
  return (candidate: unknown) => {
    const runId = normalizeOptionalString(candidate);
    return runId && runs.has(runId) ? { runId } : undefined;
  };
}

export function isKeyedAssistantStreamFallbackMessage(message: unknown): boolean {
  return readAssistantStreamSegmentIdentity(message) !== undefined;
}

export function optionalRunIdentity(value: unknown) {
  const runId = normalizeOptionalString(value);
  return runId ? { runId, boundaryId: `send:${runId}` } : undefined;
}

export function optionalBoundaryIdentity(value: unknown): { boundaryId: string } | undefined {
  const runId = normalizeOptionalString(value);
  return runId ? { boundaryId: `send:${runId}` } : undefined;
}

export function createToolCallLookup<Value>() {
  const exact = new Map<string, Value>();
  const unique = new Map<string, Value | null>();
  return {
    add(runId: string | undefined, callId: string | undefined, value: Value) {
      if (!callId) {
        return;
      }
      if (runId) {
        exact.set(buildToolStreamIdentity(runId, callId), value);
      }
      unique.set(callId, unique.has(callId) ? null : value);
    },
    get(runId: string | undefined, callId: string | undefined): Value | undefined {
      return callId
        ? ((runId ? exact.get(buildToolStreamIdentity(runId, callId)) : undefined) ??
            unique.get(callId) ??
            undefined)
        : undefined;
    },
  };
}

export function findCurrentTurnBounds(items: ChatItem[]): TurnInsertionBounds | null {
  const userTurn = items.findLast(
    (item) => item.kind === "message" && chatItemStartsUserTurn(item),
  );
  return userTurn ? { afterKey: userTurn.key } : null;
}

export function createRunTurnLookup(items: ChatItem[]) {
  let bounds: Map<string, TurnInsertionBounds> | undefined;
  const inputs = new Map<string, TurnInsertionBounds>();
  const pagedInputCeilings = new Map<string, TurnInsertionBounds>();
  const causalBounds = new Map<string, Map<string | undefined, TurnInsertionBounds | null>>();
  let messages: unknown[] | undefined;
  const startsExecutionTurn = (item: ChatItem) =>
    chatItemStartsUserTurn(item) &&
    !(
      item.kind === "message" &&
      asRecord(item.message)?.role === "assistant" &&
      isInterSessionMessage(item.message)
    );
  return (runId: string, afterUserSendId?: string): TurnInsertionBounds | null => {
    if (!bounds) {
      bounds = new Map();
      let previousInput: TurnInsertionBounds | undefined;
      const open = new Map<string, TurnInsertionBounds>();
      for (const item of items) {
        if (!startsExecutionTurn(item)) {
          continue;
        }
        if (previousInput) {
          previousInput.beforeKey = item.key;
        }
        previousInput = { afterKey: item.key };
        const identity = item.kind === "message" ? readSessionMessageIdentity(item.message) : null;
        if (identity?.sendId) {
          inputs.set(identity.sendId, previousInput);
        }
        const target = item.kind === "message" ? persistedSteerTargetRunId(item.message) : null;
        for (const [owner, interval] of open) {
          if (owner !== target) {
            interval.beforeKey = item.key;
            open.delete(owner);
          }
        }
        const owner = identity?.role === "user" ? identity.runId : null;
        for (const id of [owner, target]) {
          if (id && !bounds.has(id)) {
            const interval = { afterKey: item.key };
            bounds.set(id, interval);
            open.set(id, interval);
            if (id === target) {
              pagedInputCeilings.set(id, { beforeKey: item.key });
            }
          }
        }
      }
    }
    const retainedInputBounds =
      (afterUserSendId
        ? (inputs.get(afterUserSendId) ?? pagedInputCeilings.get(runId))
        : undefined) ?? bounds.get(runId);
    if (retainedInputBounds) {
      return retainedInputBounds;
    }
    let byInput = causalBounds.get(runId);
    if (byInput?.has(afterUserSendId)) {
      return byInput.get(afterUserSendId)!;
    }
    messages ??= items.map((item) => (item.kind === "message" ? item.message : null));
    const interval = knownStreamCausalInterval(messages, runId, afterUserSendId);
    const ceiling = interval
      ? items.find(
          (item, index) =>
            index >= interval.start &&
            index < interval.end &&
            startsExecutionTurn(item) &&
            (item.kind !== "message" || transcriptRunId(item.message) !== runId),
        )
      : undefined;
    const result = interval
      ? {
          afterKey: items[interval.start - 1]?.key,
          beforeKey: ceiling?.key ?? items[interval.end]?.key,
        }
      : null;
    if (!byInput) {
      byInput = new Map();
      causalBounds.set(runId, byInput);
    }
    byInput.set(afterUserSendId, result);
    return result;
  };
}

export function resolveRunInsertionBounds(
  findRunBounds: ReturnType<typeof createRunTurnLookup>,
  runId: unknown,
  currentRunId: string | null | undefined,
  currentTurnBounds: TurnInsertionBounds | null,
  firstHistoryItem: Extract<ChatItem, { kind: "message" }> | undefined,
): TurnInsertionBounds | null {
  if (typeof runId !== "string" || !runId.trim()) {
    return currentRunId != null ? currentTurnBounds : null;
  }
  const runBounds = findRunBounds(runId);
  if (runId === currentRunId) {
    return runBounds ?? currentTurnBounds;
  }
  if (runBounds || currentRunId == null) {
    return runBounds;
  }
  if (firstHistoryItem && firstHistoryItem.key === currentTurnBounds?.afterKey) {
    const first = readSessionMessageIdentity(firstHistoryItem.message);
    if (first?.role === "user" && !first.isImported && first.sequence === 1) {
      return currentTurnBounds;
    }
  }
  return currentTurnBounds?.afterKey ? { beforeKey: currentTurnBounds.afterKey } : null;
}

export function activeReplyBounds(
  items: ChatItem[],
  bounds: TurnInsertionBounds | undefined,
  runId: string | null | undefined,
  segments: readonly ChatStreamSegment[],
  tools: readonly { runId?: string; callId?: string }[],
) {
  if (!runId || !bounds?.beforeKey) {
    return bounds;
  }
  const calls = new Set<string>();
  for (const tool of tools) {
    if (tool.runId === runId && tool.callId) {
      calls.add(tool.callId);
    }
  }
  for (const part of segments) {
    if (part.persisted && part.runId === runId && part.toolCallId) {
      calls.add(part.toolCallId);
    }
  }
  if (!calls.size) {
    return bounds;
  }
  let beforeKey: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item || item.key === bounds.beforeKey) {
      break;
    }
    if (chatItemStartsUserTurn(item)) {
      beforeKey = item.key;
    } else if (
      item.kind === "message" &&
      readSessionMessageIdentity(item.message)?.isImported &&
      extractToolMessageRefs(item.message).some(
        (ref) => calls.has(ref.id) && (!ref.runId || ref.runId === runId),
      )
    ) {
      return { afterKey: item.key, beforeKey };
    }
  }
  return bounds;
}

export function applyPersistedToolInvocationBounds(
  items: ChatItem[],
  tools: Array<ChatProjection<Extract<ChatItem, { kind: "message" }>>>,
  segments: readonly ChatStreamSegment[],
  activeRunId: string | null | undefined,
): void {
  if (tools.length === 0) {
    return;
  }
  const invocations = new Map<string, TurnInsertionBounds | null>();
  let bounds: TurnInsertionBounds = {};
  for (const item of items) {
    if (item.kind === "divider" || item.kind === "compaction") {
      invocations.clear();
    }
    if (chatItemStartsUserTurn(item) || item.kind === "divider" || item.kind === "compaction") {
      bounds.beforeKey = item.key;
      bounds = { afterKey: item.key };
    } else if (item.kind === "message") {
      for (const ref of extractToolMessageRefs(item.message)) {
        if (!ref.runId) {
          continue;
        }
        const key = buildToolStreamIdentity(ref.runId, ref.id);
        invocations.set(
          key,
          invocations.has(key) && invocations.get(key) !== bounds ? null : bounds,
        );
      }
    }
  }
  const persistedCallIds = new Set(
    segments.flatMap((segment) =>
      segment.persisted && !segment.itemId && segment.runId === activeRunId && segment.toolCallId
        ? [segment.toolCallId]
        : [],
    ),
  );
  for (const tool of tools) {
    const refs = extractToolMessageRefs(tool.item.message);
    const matching = refs.map((ref) =>
      ref.runId ? invocations.get(buildToolStreamIdentity(ref.runId, ref.id)) : undefined,
    );
    const [first] = matching;
    if (first && matching.every((candidate) => candidate === first)) {
      tool.bounds = first;
    }
    const [ref] = refs;
    if (!persistedCallIds.size || refs.length !== 1 || !ref?.runId || ref.runId !== activeRunId) {
      continue;
    }
    const { minimum, maximum } = insertionIndexesForBounds(items, tool.bounds);
    const imports = items
      .slice(minimum, maximum)
      .filter(
        (item) =>
          item.kind === "message" &&
          asRecord(item.message)?.provider === "claude-cli" &&
          readSessionMessageIdentity(item.message)?.isImported &&
          readSessionMessageIdentity(item.message)?.role === "assistant" &&
          extractToolMessageRefs(item.message).some(
            (saved) => saved.id === ref.id && (!saved.runId || saved.runId === ref.runId),
          ),
      );
    const [saved] = imports;
    if (imports.length !== 1 || saved?.kind !== "message") {
      continue;
    }
    const savedRefs = extractToolMessageRefs(saved.message);
    if (
      !savedRefs.some(
        (call) => (!call.runId || call.runId === ref.runId) && persistedCallIds.has(call.id),
      )
    ) {
      continue;
    }
    const index = items.indexOf(saved);
    tool.bounds = extractText(saved.message)?.trim()
      ? { afterKey: saved.key, beforeKey: items[index + 1]?.key }
      : { afterKey: items[index - 1]?.key, beforeKey: saved.key };
  }
}
