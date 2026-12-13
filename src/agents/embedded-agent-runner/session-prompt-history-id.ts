import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionEntry } from "../sessions/session-manager-types.js";

function readHistoryId(entries: SessionEntry[], boundaryCount: number | undefined) {
  const checkpoint = entries.findLast(
    (e) =>
      e.type === "custom" &&
      e.customType === "openclaw.system-prompt" &&
      isRecord(e.data) &&
      "historyId" in e.data,
  );
  const data = checkpoint?.type === "custom" && isRecord(checkpoint.data) ? checkpoint.data : {};
  // SAFETY: session-prompt-state alone writes openclaw.system-prompt checkpoints; historyId is string | null.
  const checkpointId = (data.historyId as string | null | undefined) ?? null;
  if (boundaryCount !== undefined && data.boundaryCount === boundaryCount) {
    return checkpointId;
  }
  const boundary = entries.findLast((e) => e.type === "compaction" || e.type === "reset");
  if (boundary) {
    return boundary.id;
  }
  if (boundaryCount === undefined || (boundaryCount === 0 && data.boundaryCount === undefined)) {
    return checkpointId;
  }
  return undefined;
}

export function resolvePromptHistoryId(params: {
  state: { historyBoundary?: { count: number; id: string | null } };
  entries: SessionEntry[];
  historyBoundaryCount?: number;
}): string | null {
  const previous = params.state.historyBoundary;
  if (previous && previous.count === params.historyBoundaryCount) {
    return previous.id;
  }
  const read = readHistoryId(params.entries, params.historyBoundaryCount);
  const id = read === undefined ? `unknown:${params.historyBoundaryCount}` : read;
  if (params.historyBoundaryCount !== undefined) {
    params.state.historyBoundary = { count: params.historyBoundaryCount, id };
  }
  return id;
}
