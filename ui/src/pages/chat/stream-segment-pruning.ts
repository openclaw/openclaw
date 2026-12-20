import {
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  streamSegmentUsesAccumulatedText,
  type ChatStreamSegment,
} from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { knownStreamCausalInterval } from "./stream-causal-boundary.ts";
import type { ToolStreamReconciliationState } from "./stream-reconciliation.ts";
import type { ToolStreamState } from "./tool-stream-contract.ts";
import {
  createSegmentToolRefReader,
  extractToolMessageRefs,
  resolveLiveToolStreamRefs,
  resolveMatchingLiveToolIdentity,
} from "./tool-stream-identity.ts";

function pruneAccumulatedStreamSegments(
  segments: readonly ChatStreamSegment[],
  activeRunId: string | null | undefined,
  shouldPrune: (segment: ChatStreamSegment, index: number) => boolean,
): ChatStreamSegment[] {
  return segments.flatMap((segment, index) => {
    if (!shouldPrune(segment, index)) {
      return [segment];
    }
    const foreignRun = Boolean(segment.runId && activeRunId && segment.runId !== activeRunId);
    return !foreignRun && streamSegmentUsesAccumulatedText(segment)
      ? [{ ...segment, persisted: true as const }]
      : [];
  });
}

export function reconcileNativeToolPreambles(
  state: ChatState,
  runId: string,
  snapshot = "",
  starts?: ReadonlyMap<string, number>,
) {
  const segments = state.chatStreamSegments;
  if (
    !snapshot &&
    !segments.some(
      (part) => !part.persisted && part.runId === runId && part.itemId && part.toolCallId,
    )
  ) {
    return;
  }
  const messages = state.chatMessages;
  const interval = knownStreamCausalInterval(messages, runId);
  if (!interval && !starts?.size) {
    return;
  }
  const imported = new Map<string, string>();
  const preceding: string[] = [];
  let covered = 0;
  for (const message of interval ? messages.slice(interval.start, interval.end) : messages) {
    const identity = readSessionMessageIdentity(message);
    if (!interval && identity?.role === "user") {
      break;
    }
    if (
      asOptionalRecord(message)?.provider !== "claude-cli" ||
      !identity?.isImported ||
      identity.role !== "assistant" ||
      (identity.runId && identity.runId !== runId)
    ) {
      preceding.length = 0;
      continue;
    }
    const text = extractText(message)?.trim();
    if (text) {
      preceding.push(text);
    }
    const [call] = extractToolMessageRefs(message);
    if (!call) {
      continue;
    }
    const end = starts?.get(call.id);
    if (preceding.length && (!starts || end !== undefined)) {
      const preamble = preceding.join("\n\n");
      imported.set(call.id, preamble);
      if (
        end &&
        end > covered &&
        end <= snapshot.length &&
        snapshot.slice(covered, end).trim() === preamble
      ) {
        covered = end;
      }
    }
    preceding.length = 0;
  }
  if (!imported.size) {
    return;
  }
  const prefix = snapshot.slice(0, covered);
  const durable = state.chatStream?.startsWith(prefix) ? prefix : "";
  const retained: ChatStreamSegment[] = [];
  let marked = false;
  for (const part of segments) {
    const { toolCallId, itemId, text } = part;
    const native = part.runId === runId && toolCallId && imported.get(toolCallId);
    if (native && !itemId && durable && durable.startsWith(text)) {
      continue;
    }
    if (native && itemId && native === text.trim()) {
      imported.delete(toolCallId);
      if (!part.persisted) {
        marked = true;
        retained.push({ ...part, persisted: true });
        continue;
      }
    }
    retained.push(part);
  }
  if (
    durable &&
    !retained.some(
      (part) => !part.itemId && part.persisted && part.runId === runId && part.text === durable,
    )
  ) {
    retained.push({
      runId,
      text: durable,
      ts: state.chatStreamStartedAt ?? Date.now(),
      persisted: true,
    });
  } else if (!marked && retained.length === segments.length) {
    return;
  }
  state.chatStreamSegments = retained;
}

export function prunePersistedAssistantStreamSegments(
  state: Pick<ToolStreamState, "chatStreamSegments">,
  message: unknown,
): void {
  const identity = readAssistantStreamSegmentIdentity(message);
  if (!identity) {
    return;
  }
  const segments = state.chatStreamSegments.filter((segment) => {
    const runId = normalizeOptionalString(segment.runId);
    const sameRun = !identity.runId || !runId || identity.runId === runId;
    return normalizeOptionalString(segment.itemId) !== identity.itemId || !sameRun;
  });
  if (segments.length !== state.chatStreamSegments.length) {
    state.chatStreamSegments = segments;
  }
}

export function prunePersistedToolStreamMessages(
  state: ToolStreamReconciliationState,
  persistedToolIds: Set<string>,
) {
  if (persistedToolIds.size === 0) {
    return;
  }
  const liveToolRefs = resolveLiveToolStreamRefs(state);
  for (const id of persistedToolIds) {
    state.toolStreamById.delete(id);
  }
  state.toolStreamOrder = state.toolStreamOrder.filter((id) => !persistedToolIds.has(id));
  state.chatToolMessages = state.chatToolMessages.filter((message) => {
    const refs = extractToolMessageRefs(message);
    return refs.every((ref) => {
      const identity = resolveMatchingLiveToolIdentity(ref, liveToolRefs);
      return identity === undefined || !persistedToolIds.has(identity);
    });
  });
  const readToolRef = createSegmentToolRefReader(liveToolRefs);
  state.chatStreamSegments = pruneAccumulatedStreamSegments(
    state.chatStreamSegments,
    state.chatRunId,
    (segment) => {
      if (segment.persisted === true) {
        return false;
      }
      const { callId, runId, indexed } = readToolRef(segment);
      const toolIdentity = callId
        ? resolveMatchingLiveToolIdentity({ id: callId, runId }, liveToolRefs)
        : indexed?.identity;
      return Boolean(toolIdentity && persistedToolIds.has(toolIdentity));
    },
  );
}
