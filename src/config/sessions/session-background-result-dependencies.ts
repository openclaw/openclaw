import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
  retiresPendingBackgroundResults,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { getLogger } from "../../logging/logger.js";

export function fitBackgroundResultDependencies<
  Row extends { seq: number; serialized_bytes: number },
>(
  selectedNewestFirst: readonly Row[],
  candidates: readonly (Row & { event: unknown })[],
  headerBytes: number,
  maxBytes?: number,
  reservedSeq?: number,
  requiredRows: readonly Row[] = [],
): {
  rows: Row[];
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
  const retained = new Map<number, Row>();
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
    const additions = new Map<number, Row>();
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
