import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
  retiresPendingBackgroundResults,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { getLogger } from "../../logging/logger.js";

export function fitBackgroundResultDependencies(
  selectedNewestFirst: readonly { seq: number; serialized_bytes: number }[],
  candidates: readonly { seq: number; serialized_bytes: number; event: unknown }[],
  headerBytes: number,
  maxBytes?: number,
  reservedSeq?: number,
  requiredRows: readonly { seq: number; serialized_bytes: number }[] = [],
): {
  rows: { seq: number; serialized_bytes: number }[];
  serializedBytes: number;
  truncated: boolean;
  unavailableResultId?: string;
  firstBackgroundId?: string;
} {
  // Candidates follow the active branch. A side append can store a child before its
  // parent, so only use branch positions to decide which results a marker can see.
  const placements = new Map<number, { ids: readonly string[]; after: number; before: number }>();
  let after = -1;
  const sources = new Map<string, number>();
  const pending = new Map<string, (typeof candidates)[number]>();
  for (const [position, row] of candidates.entries()) {
    const entry = asOptionalRecord(row.event);
    if (retiresPendingBackgroundResults(entry?.type)) {
      after = position;
      pending.clear();
    }
    if (
      entry?.type === "message" &&
      typeof entry.id === "string" &&
      isPendingBackgroundResultMessage(entry.message)
    ) {
      sources.set(entry.id, position);
      pending.set(entry.id, row);
    }
    const placement = readBackgroundResultPlacement(entry);
    if (placement) {
      // Fitting runs newest first, but each marker resolves in its own original scope.
      placements.set(row.seq, { ids: placement.resultEntryIds, after, before: position });
      for (const id of placement.resultEntryIds) {
        pending.delete(id);
      }
    }
  }
  if (sources.size === 0 && placements.size === 0 && requiredRows.length === 0) {
    return {
      rows: selectedNewestFirst.toSorted((left, right) => left.seq - right.seq),
      serializedBytes:
        headerBytes + selectedNewestFirst.reduce((total, row) => total + row.serialized_bytes, 0),
      truncated: false,
    };
  }
  const retained = new Map<number, { seq: number; serialized_bytes: number }>();
  let serializedBytes = headerBytes;
  for (const row of [...requiredRows, ...pending.values()]) {
    if (!retained.has(row.seq)) {
      retained.set(row.seq, row);
      serializedBytes += row.serialized_bytes;
    }
  }
  if (maxBytes !== undefined && serializedBytes > maxBytes) {
    throw new RangeError(
      requiredRows.length > 0
        ? "Required session context payload exceeds the session context limit"
        : "Required background result payload exceeds the session context limit",
    );
  }
  const boundary = selectedNewestFirst.find((row) => row.seq === reservedSeq);
  if (
    boundary &&
    !retained.has(boundary.seq) &&
    (maxBytes === undefined || serializedBytes + boundary.serialized_bytes <= maxBytes)
  ) {
    retained.set(boundary.seq, boundary);
    serializedBytes += boundary.serialized_bytes;
  }
  let unavailableResultId: string | undefined;
  let truncated = false;
  // Keep the newest turn when an older placement cannot fit. Side appends can
  // reverse storage order, so restore sequence order only after fitting.
  for (const row of selectedNewestFirst) {
    const additions = new Map<number, { seq: number; serialized_bytes: number }>();
    if (!retained.has(row.seq)) {
      additions.set(row.seq, row);
    }
    let missing: string | undefined;
    const placement = placements.get(row.seq);
    if (placement) {
      for (const id of placement.ids) {
        const position = sources.get(id);
        if (position === undefined || position <= placement.after || position >= placement.before) {
          missing ??= id;
          continue;
        }
        const source = candidates[position]!;
        if (!retained.has(source.seq)) {
          additions.set(source.seq, source);
        }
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
    // A marker cut by the byte budget never entered the read.
    unavailableResultId ??= missing;
    for (const addition of additions.values()) {
      retained.set(addition.seq, addition);
    }
    serializedBytes += bytes;
  }
  let firstBackgroundId: string | undefined;
  for (const [id, position] of sources) {
    if (retained.has(candidates[position]!.seq)) {
      firstBackgroundId = id;
      break;
    }
  }
  return {
    rows: [...retained.values()].toSorted((left, right) => left.seq - right.seq),
    serializedBytes,
    truncated,
    unavailableResultId,
    firstBackgroundId,
  };
}

/** Storage and byte ranges keep raw order. A missing parent links to the preceding
 * retained entry on the active branch, even for side appends stored out of order.
 */
export function collectBoundedContextOpaqueParents(
  rows: readonly { event: unknown; activePosition?: number }[],
  parents: ReadonlyMap<string, string | null>,
  leafId: string | null | undefined,
  injected: unknown,
  firstBackgroundId: string | undefined,
): Map<string, string | null> {
  const links = new Map<string, string | null>();
  // Unpositioned fork metadata uses the existing ordered fork read.
  const ordered = rows.every((row) => row.activePosition !== undefined)
    ? rows.toSorted((a, b) => a.activePosition! - b.activePosition!)
    : rows;
  let previousId: string | undefined;
  let hasBackground = false;
  for (const { event } of ordered) {
    const entry = asOptionalRecord(event);
    if (typeof entry?.id !== "string") {
      continue;
    }
    // Only a retained result requires a path across an injected compaction.
    // A reset or detached settings alone must never restore earlier history.
    const connect = event !== injected || (hasBackground && entry.type === "compaction");
    const parentId = parents.has(entry.id) ? parents.get(entry.id) : entry.parentId;
    if (
      connect &&
      previousId !== undefined &&
      typeof parentId === "string" &&
      parentId !== previousId
    ) {
      links.set(parentId, previousId);
    }
    hasBackground ||= entry.id === firstBackgroundId;
    previousId = entry.id;
  }
  if (leafId && leafId !== previousId) {
    links.set(leafId, previousId ?? null);
  }
  return links;
}

/** Bound diagnostics to one opaque identifier per read, even for a long stale list. */
export function reportUnavailableBackgroundResult(id?: string): void {
  if (id === undefined) {
    return;
  }
  try {
    getLogger().warn({
      event: "background-result-placement-unavailable",
      resultEntryIdHash: redactIdentifier(id),
    });
  } catch {
    // A diagnostic sink must not make a recoverable session unreadable again.
  }
}
