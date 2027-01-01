import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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

export function selectTranscriptRewritePage<Row extends { id: string; bytes: number }>(
  rows: readonly Row[],
  retainedIds: readonly string[],
  parentId: string | null,
) {
  const retained = new Set(retainedIds);
  const order: string[] = [];
  const omitted: Row[] = [];
  let bytes = 0;
  for (const row of rows) {
    const held = retained.has(row.id);
    if (
      order.length === REWRITE_PAGE_ROWS ||
      (!held && omitted.length && bytes + row.bytes > 1024 * 1024)
    ) {
      return { rewrite: { parentId, order, nextEntryId: row.id }, omitted };
    }
    order.push(row.id);
    if (!held) {
      bytes += row.bytes;
      omitted.push(row);
    }
  }
  return { rewrite: { parentId, order }, omitted };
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
