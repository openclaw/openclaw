import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { getLogger } from "../../logging/logger.js";

/**
 * Reserve accepted artifacts before filling the ordinary suffix; a placement owns its payload cost.
 * The reserved boundary stands for all earlier history: it outranks newer rows, but never a
 * required payload.
 */
export function fitBackgroundResultDependencies(
  selected: readonly { seq: number; serialized_bytes: number }[],
  candidates: readonly { seq: number; serialized_bytes: number; event: unknown }[],
  headerBytes: number,
  maxBytes?: number,
  reservedSeq?: number,
): {
  rows: { seq: number; serialized_bytes: number }[];
  serializedBytes: number;
  truncated: boolean;
  unavailablePlacementResultIds: readonly string[];
} {
  return fitBackgroundResultDependencyFacts(
    selected,
    candidates.map((row) => {
      const entry = asOptionalRecord(row.event);
      return {
        ...row,
        type: entry?.type,
        id: entry?.id,
        pending: entry?.type === "message" && isPendingBackgroundResultMessage(entry.message),
        placement: readBackgroundResultPlacement(entry)?.resultEntryIds,
      };
    }),
    headerBytes,
    maxBytes,
    reservedSeq,
  );
}

/** The native compaction reader supplies navigation facts, never payload-shaped entries. */
function fitBackgroundResultDependencyFacts(
  selected: readonly { seq: number; serialized_bytes: number }[],
  candidates: readonly {
    seq: number;
    serialized_bytes: number;
    type: unknown;
    id: unknown;
    pending: boolean;
    placement?: readonly string[];
  }[],
  headerBytes: number,
  maxBytes?: number,
  reservedSeq?: number,
): {
  rows: { seq: number; serialized_bytes: number }[];
  serializedBytes: number;
  truncated: boolean;
  unavailablePlacementResultIds: readonly string[];
} {
  const placements = new Map<number, readonly string[]>();
  const unavailablePlacementResultIds = new Set<string>();
  const sources = new Map<string, (typeof candidates)[number]>();
  const pending = new Map<string, (typeof candidates)[number]>();
  for (const row of candidates) {
    if (row.type === "reset" || row.type === "branch_summary") {
      pending.clear();
    }
    if (row.pending && typeof row.id === "string") {
      sources.set(row.id, row);
      pending.set(row.id, row);
    }
    if (row.placement) {
      placements.set(row.seq, row.placement);
      for (const id of row.placement) {
        pending.delete(id);
      }
    }
  }
  if (sources.size === 0 && placements.size === 0) {
    return {
      rows: [...selected],
      serializedBytes:
        headerBytes + selected.reduce((total, row) => total + row.serialized_bytes, 0),
      truncated: false,
      unavailablePlacementResultIds: [],
    };
  }
  const retained = new Map<number, { seq: number; serialized_bytes: number }>();
  let serializedBytes = headerBytes;
  for (const row of pending.values()) {
    retained.set(row.seq, row);
    serializedBytes += row.serialized_bytes;
  }
  if (maxBytes !== undefined && serializedBytes > maxBytes) {
    throw new RangeError("Required background result payload exceeds the session context limit");
  }
  const boundary = selected.find((row) => row.seq === reservedSeq);
  if (
    boundary &&
    (maxBytes === undefined || serializedBytes + boundary.serialized_bytes <= maxBytes)
  ) {
    retained.set(boundary.seq, boundary);
    serializedBytes += boundary.serialized_bytes;
  }
  let truncated = false;
  for (const row of selected.toSorted((left, right) => right.seq - left.seq)) {
    const additions = new Map<number, { seq: number; serialized_bytes: number }>();
    if (!retained.has(row.seq)) {
      additions.set(row.seq, row);
    }
    for (const id of placements.get(row.seq) ?? []) {
      const source = sources.get(id);
      if (!source) {
        unavailablePlacementResultIds.add(id);
        continue;
      }
      if (!retained.has(source.seq)) {
        additions.set(source.seq, source);
      }
    }
    const bytes = [...additions.values()].reduce(
      (total, addition) => total + addition.serialized_bytes,
      0,
    );
    if (maxBytes !== undefined && serializedBytes + bytes > maxBytes) {
      truncated = true;
      break;
    }
    for (const addition of additions.values()) {
      retained.set(addition.seq, addition);
    }
    serializedBytes += bytes;
  }
  return {
    rows: [...retained.values()].toSorted((left, right) => left.seq - right.seq),
    serializedBytes,
    truncated,
    unavailablePlacementResultIds: [...unavailablePlacementResultIds],
  };
}

export function reportUnavailableBackgroundResultPlacementIds(
  identity: { sessionId?: string; sessionKey?: string },
  resultEntryIds: readonly string[],
): void {
  if (resultEntryIds.length === 0) {
    return;
  }
  try {
    getLogger().warn({
      event: "background-result-placement-unavailable",
      ...identity,
      resultEntryIds: [...resultEntryIds],
    });
  } catch {}
}

export function findUnavailableBackgroundResultPlacementResultIds(
  entries: readonly unknown[],
): readonly string[] {
  const byId = new Map<string, unknown>();
  for (const entry of entries) {
    const record = asOptionalRecord(entry);
    if (record && typeof record.id === "string") {
      byId.set(record.id, record);
    }
  }
  const unavailable = new Set<string>();
  for (const entry of entries) {
    for (const id of scanPlacementResultIds(entry)) {
      const result = byId.get(id);
      const record = asOptionalRecord(result);
      if (record?.type !== "message" || !isPendingBackgroundResultMessage(record.message)) {
        unavailable.add(id);
      }
    }
  }
  return [...unavailable];
}

function scanPlacementResultIds(entry: unknown): readonly string[] {
  const record = asOptionalRecord(entry);
  if (record?.type !== "custom" || record.customType !== BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE) {
    return [];
  }
  const data = asOptionalRecord(record.data);
  const afterEntryId = data?.afterEntryId;
  if (afterEntryId !== null && typeof afterEntryId !== "string") {
    return [];
  }
  const ids = data?.resultEntryIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}
