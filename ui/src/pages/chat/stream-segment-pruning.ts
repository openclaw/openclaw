import {
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  advanceAccumulatedStreamText,
  streamSegmentUsesAccumulatedText,
  trimAccumulatedStreamPrefix,
  type ChatStreamSegment,
} from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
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

function consumeNativeNote(rows: string[], text: string) {
  let remaining = text;
  for (const [index, row] of rows.entries()) {
    if (remaining === row) {
      rows.splice(0, index + 1);
      return true;
    }
    if (remaining.startsWith(row + "\n\n")) {
      remaining = remaining.slice(row.length + 2);
    } else if (remaining !== text) {
      return false;
    }
  }
  return false;
}

function matchesAccumulatedNotes(rows: string[], text: string) {
  let remaining = text;
  for (const row of rows.toReversed()) {
    if (remaining === row) {
      return true;
    }
    if (!remaining.endsWith("\n\n" + row)) {
      return false;
    }
    remaining = remaining.slice(0, -row.length - 2);
  }
  return false;
}

export function reconcileNativeToolPreambles(
  state: ChatState,
  runId: string,
  starts?: ReadonlySet<string>,
) {
  const segments = state.chatStreamSegments;
  if (!segments.some((part) => part.runId === runId && part.toolCallId && !part.persisted)) {
    return;
  }
  const messages = state.chatMessages.filter(
    (message) =>
      asOptionalRecord(message)?.role !== "user" || resolveMessageRole(message) !== "toolResult",
  );
  const interval = knownStreamCausalInterval(messages, runId);
  const boundaries =
    starts ??
    new Set(
      segments.flatMap((part) =>
        part.runId === runId && part.toolCallId ? [part.toolCallId] : [],
      ),
    );
  const imported = new Map<string, { notes: string[]; cumulative: string[] }>();
  const preceding: string[] = [];
  const current: string[] = [];
  for (const [index, message] of messages.entries()) {
    const identity = readSessionMessageIdentity(message);
    if (
      asOptionalRecord(message)?.provider !== "claude-cli" ||
      !identity?.isImported ||
      identity.role !== "assistant" ||
      (identity.runId && identity.runId !== runId) ||
      (!identity.runId && interval && index < interval.start)
    ) {
      if (identity?.role !== "user" || (interval && index < interval.start)) {
        preceding.length = 0;
      }
      current.length = 0;
      continue;
    }
    const text = extractText(message)?.trim();
    if (text) {
      current.push(text);
    }
    const [call] = extractToolMessageRefs(message);
    if (!call) {
      continue;
    }
    if (current.length) {
      preceding.push(current.join("\n\n"));
    }
    if (boundaries.has(call.id)) {
      if (current.length) {
        imported.set(call.id, { notes: current.splice(0), cumulative: preceding.splice(0) });
      } else {
        preceding.length = 0;
      }
    }
    current.length = 0;
  }
  if (!imported.size) {
    return;
  }
  let previous: string | null = null;
  let retained: typeof segments | undefined;
  for (const [index, part] of segments.entries()) {
    const { toolCallId, itemId, text } = part;
    if (part.runId !== runId) {
      continue;
    }
    const note = itemId ? text : trimAccumulatedStreamPrefix(text, previous);
    if (!itemId) {
      previous = advanceAccumulatedStreamText(previous, text);
    }
    const saved = toolCallId && imported.get(toolCallId);
    if (!toolCallId || !saved) {
      continue;
    }
    if (itemId) {
      if (!consumeNativeNote(saved.notes, note.trim())) {
        continue;
      }
    } else {
      if (!matchesAccumulatedNotes(saved.cumulative, note.trim())) {
        continue;
      }
      imported.delete(toolCallId);
    }
    if (part.persisted) {
      continue;
    }
    retained ??= segments.slice();
    retained[index] = { ...part, persisted: true };
  }
  if (retained) {
    state.chatStreamSegments = retained;
  }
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
