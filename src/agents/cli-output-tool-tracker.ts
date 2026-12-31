import type { CliToolResultDelta, CliToolUseStartDelta } from "./cli-output-contracts.js";
import type { LiveEditDiffProgressState } from "./embedded-agent-live-edit-diff.js";

type PendingToolUse = {
  toolCallId: string;
  name: string;
  kind: CliToolUseStartDelta["kind"];
  inputJsonParts: string[];
  inputJsonLength: number;
  inputJsonDropped?: boolean;
  blockInput?: Record<string, unknown>;
  chargedChars: number;
};

export type ToolUseTracker = {
  pendingByIndex: Map<number, PendingToolUse>;
  inputProgressById: Map<string, LiveEditDiffProgressState>;
  startedTools: Map<string, { name: string; nativeAssistantId?: string }>;
  resultDeliveredIds: Set<string>;
  pendingInputChars: number;
};

//
const MAX_TRACKED_TOOL_IDS = 4096;
const MAX_PENDING_TOOL_BLOCKS = 256;
//
const MAX_PENDING_TOOL_INPUT_CHARS = 8 * 1024 * 1024;

export function boundCliStreamIds<K, V>(entries: Set<K> | Map<K, V>): boolean {
  if (entries.size <= MAX_TRACKED_TOOL_IDS) {
    return false;
  }
  while (entries.size > MAX_TRACKED_TOOL_IDS) {
    const oldest = entries.keys().next();
    if (oldest.done) {
      break;
    }
    entries.delete(oldest.value);
  }
  return true;
}

function measurePendingToolSnapshotChars(blockInput: Record<string, unknown>): number {
  try {
    return JSON.stringify(blockInput).length;
  } catch {
    return MAX_PENDING_TOOL_INPUT_CHARS + 1;
  }
}

export function releasePendingToolUse(
  tracker: ToolUseTracker,
  index: number,
): PendingToolUse | undefined {
  const pending = tracker.pendingByIndex.get(index);
  if (!pending) {
    return undefined;
  }
  tracker.pendingByIndex.delete(index);
  tracker.pendingInputChars -= pending.chargedChars;
  pending.chargedChars = 0;
  return pending;
}

export function beginPendingToolUse(
  tracker: ToolUseTracker,
  index: number,
  init: {
    toolCallId: string;
    name: string;
    kind: CliToolUseStartDelta["kind"];
    blockInput?: Record<string, unknown>;
  },
): void {
  releasePendingToolUse(tracker, index);
  const pending: PendingToolUse = {
    toolCallId: init.toolCallId,
    name: init.name,
    kind: init.kind,
    inputJsonParts: [],
    inputJsonLength: 0,
    chargedChars: 0,
  };
  tracker.pendingByIndex.set(index, pending);
  for (const oldestIndex of tracker.pendingByIndex.keys()) {
    if (tracker.pendingByIndex.size <= MAX_PENDING_TOOL_BLOCKS) {
      break;
    }
    const evicted = releasePendingToolUse(tracker, oldestIndex);
    if (evicted) {
      tracker.inputProgressById.delete(evicted.toolCallId);
    }
  }
  if (init.blockInput) {
    const snapshotChars = measurePendingToolSnapshotChars(init.blockInput);
    if (tracker.pendingInputChars + snapshotChars <= MAX_PENDING_TOOL_INPUT_CHARS) {
      pending.blockInput = init.blockInput;
      pending.chargedChars = snapshotChars;
      tracker.pendingInputChars += snapshotChars;
    }
  }
}

export function appendPendingToolInput(
  tracker: ToolUseTracker,
  index: number,
  partial: string,
): void {
  const pending = tracker.pendingByIndex.get(index);
  if (!pending || pending.inputJsonDropped) {
    return;
  }
  if (tracker.pendingInputChars + partial.length > MAX_PENDING_TOOL_INPUT_CHARS) {
    let bufferedChars = 0;
    for (const part of pending.inputJsonParts) {
      bufferedChars += part.length;
    }
    tracker.pendingInputChars -= bufferedChars;
    pending.chargedChars -= bufferedChars;
    pending.inputJsonParts.length = 0;
    pending.inputJsonDropped = true;
    return;
  }
  pending.inputJsonParts.push(partial);
  pending.inputJsonLength += partial.length;
  pending.chargedChars += partial.length;
  tracker.pendingInputChars += partial.length;
}

export function createToolUseTracker(): ToolUseTracker {
  return {
    pendingByIndex: new Map(),
    inputProgressById: new Map(),
    startedTools: new Map(),
    resultDeliveredIds: new Set(),
    pendingInputChars: 0,
  };
}

export function emitToolStartOnce(
  tracker: ToolUseTracker,
  toolCallId: string,
  name: string,
  kind: CliToolUseStartDelta["kind"],
  args: Record<string, unknown>,
  onToolUseStart?: (delta: CliToolUseStartDelta) => void,
  nativeAssistantId?: string,
): void {
  tracker.inputProgressById.delete(toolCallId);
  const started = tracker.startedTools.get(toolCallId);
  if (started) {
    if (nativeAssistantId) {
      started.nativeAssistantId = nativeAssistantId;
    }
    return;
  }
  tracker.startedTools.set(toolCallId, { name, nativeAssistantId });
  boundCliStreamIds(tracker.startedTools);
  onToolUseStart?.({ toolCallId, name, kind, args });
}

export function emitToolResultOnce(
  tracker: ToolUseTracker,
  toolCallId: string,
  isError: boolean,
  result: unknown,
  onToolResult?: (delta: CliToolResultDelta) => void,
  resultRecord?: {
    name?: string;
    nativeResultId?: string;
    webSearchResults?: CliToolResultDelta["webSearchResults"];
  },
): void {
  if (tracker.resultDeliveredIds.has(toolCallId)) {
    return;
  }
  tracker.resultDeliveredIds.add(toolCallId);
  boundCliStreamIds(tracker.resultDeliveredIds);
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
    ...(resultRecord?.webSearchResults ? { webSearchResults: resultRecord.webSearchResults } : {}),
    isError,
    result,
  });
}
