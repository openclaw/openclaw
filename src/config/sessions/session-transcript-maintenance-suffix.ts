import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { SessionTranscriptMaintenanceCheckpoint } from "./session-transcript-hydration.types.js";
import { projectSessionTranscriptReportFacts } from "./session-transcript-report-facts.js";
import { resolveCanonicalParentId } from "./transcript-tree.js";

export function selectTranscriptMaintenanceSuffix(
  rows: Iterable<{ event: unknown; bytes: number }>,
  checkpoint: SessionTranscriptMaintenanceCheckpoint,
  leafEntryId: string | null,
  customType: string,
): Record<string, unknown>[] | undefined {
  let parent = checkpoint.leafEntryId;
  let count = 0;
  let bytes = 0;
  let writeBytes = 0;
  const events: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (++count > 256) {
      return undefined;
    }
    const facts = projectSessionTranscriptReportFacts(row.event);
    if (
      facts.kind !== "canonical" ||
      !facts.hasParentId ||
      facts.entry.parentId !== parent ||
      facts.entry.appendMode === "side" ||
      facts.entry.type === "reset" ||
      facts.entry.type === "label"
    ) {
      return undefined;
    }
    parent = facts.entry.id;
    const event = asOptionalRecord(row.event)!;
    if (facts.entry.type === "custom" && event.customType === customType) {
      if ((writeBytes += row.bytes) > 8 * 1024 * 1024) {
        return undefined;
      }
      events.push(event);
    } else if ((bytes += row.bytes) > 1024 * 1024) {
      return undefined;
    }
  }
  return parent === leafEntryId ? events : undefined;
}

export const REWRITE_PAGE_ROWS = 128;

export function assertTranscriptRewriteVersion(
  expected: SessionTranscriptContextVersion,
  observed: SessionTranscriptContextVersion | undefined,
) {
  if (!sameSessionTranscriptContextVersion(expected, observed)) {
    throw new Error("Session transcript changed before rewrite preparation");
  }
}

// Labels apply in storage order even when a rewind selects an older branch.
// Stop at the latest valid change (including a clear) for each copied target.
export function selectRewriteLabels(
  targets: readonly string[],
  newestFirst: (remaining: ReadonlySet<string>) => Iterable<unknown>,
) {
  const remaining = new Set(targets);
  const labels = [];
  for (const event of newestFirst(remaining)) {
    if (
      isIndexedSessionEntry(event) &&
      event.type === "label" &&
      remaining.delete(event.targetId)
    ) {
      const { targetId, label, timestamp } = event;
      labels.push({ targetId, label, timestamp });
      if (!remaining.size) {
        break;
      }
    }
  }
  if (remaining.size) {
    throw new Error("Incomplete transcript rewrite labels");
  }
  return labels;
}

export function selectTranscriptRewritePage<Row extends { id: string; seq: number }>(
  rows: readonly Row[],
  retainedIds: readonly string[],
  parentId: string | null,
  byteLength: (row: Row) => number,
) {
  const retained = new Set(retainedIds);
  const order: string[] = [];
  const omitted: Row[] = [];
  let seq = Infinity;
  let bytes = 0;
  for (const row of rows) {
    const held = retained.has(row.id);
    const size = held ? 0 : byteLength(row);
    if (order.length === REWRITE_PAGE_ROWS || (omitted.length && bytes + size > 1024 * 1024)) {
      return { rewrite: { parentId, order, nextEntryId: row.id }, omitted, seq };
    }
    seq = Math.min(seq, row.seq);
    order.push(row.id);
    if (!held) {
      bytes += size;
      omitted.push(row);
    }
  }
  return { rewrite: { parentId, order }, omitted, seq };
}

export function resolveRewriteKeptTargets(
  retained: readonly string[] | undefined,
  omitted: readonly unknown[],
  controlParent: (id: string) => string | null | undefined,
) {
  const ids = new Set(retained);
  for (const event of omitted) {
    const entry = asOptionalRecord(event);
    if (
      (entry?.type === "compaction" || entry?.type === "reset") &&
      typeof entry.firstKeptEntryId === "string"
    ) {
      ids.add(entry.firstKeptEntryId);
    }
  }
  const targets: [string, string][] = [];
  for (const id of ids) {
    const kept = resolveCanonicalParentId(id, controlParent);
    if (kept && kept !== id) {
      targets.push([id, kept]);
    }
  }
  return targets;
}
