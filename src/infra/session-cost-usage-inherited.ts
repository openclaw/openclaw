import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import { projectTranscriptNavigationFields } from "../config/sessions/transcript-navigation-fields.js";
import {
  isSessionTranscriptLeafControl,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
  type SessionTranscriptTree,
  type SessionTranscriptTreeNode,
} from "../config/sessions/transcript-tree.js";
import { carriesCompactionSummaryUsage } from "../sessions/compaction-attempt-receipt.js";
import { collectCompactionChargeTimes } from "./session-cost-usage-charge-time.js";
import type { ParsedTranscriptEntry, UsageRollupTiming } from "./session-cost-usage.types.js";

/** Navigation fields plus the header's inherited-history marker, for usage scans. */
export function projectUsageScanFields(
  event: Record<string, unknown>,
  record: Record<string, unknown>,
): void {
  projectTranscriptNavigationFields(event, record);
  if (event.type === "session" && event.inheritedThrough !== undefined) {
    record.inheritedThrough = readInheritedThrough(event);
  }
  if (event.type === "leaf" && event.billsDisplaced === true) {
    record.billsDisplaced = true;
  }
  // A maintenance rewrite re-appends one turn as a copy. Keep the supersession
  // link so billing can recognize the copies of a single turn.
  const supersedes = readNonBlankString(event.supersedesEntryId);
  if (supersedes) {
    record.supersedesEntryId = supersedes;
  }
  if (carriesCompactionSummaryUsage(event)) {
    record.compactionCharge = true;
  }
}

/**
 * Canonical billing and timing for one transcript, from the navigation owner.
 *
 * `billed` is the active path plus both branches of every leaf control, minus
 * paths an upstream transcript already counted. Usage reports money that was
 * really spent, so moving the active branch must not remove a completed turn's
 * tokens; before in-place cuts the same total came from the retired copy, which
 * kept counting the path that was active when it was retired.
 *
 * `userTurnOf` names each billed row's own nearest user ancestor on its canonical
 * path, so a reply's latency never depends on billing dedup or emission order.
 * `activeUserTurn` is the canonical active path's latest user turn: the cursor the
 * next append-only scan continues from.
 *
 * A transcript without leaf controls uses file-order timing and needs no ancestry map.
 */
type BilledTranscriptPaths<T> = {
  billed: T[];
  userTurnOf?: ReadonlyMap<T, T>;
  activeUserTurn?: T;
  visibleLeafId: string | undefined;
};

/** Only in-place cuts preserve the bill for the branch they actually displaced. */
export function billedDisplacedLeafId(
  node: SessionTranscriptTreeNode<unknown>,
): string | null | undefined {
  return isSessionTranscriptLeafControl(node.entry) && node.entry.billsDisplaced === true
    ? node.displacedLeafId
    : undefined;
}

/** The billing order is independent of where the navigation and claims are stored. */
export function claimUsageBillingPaths<T>(params: {
  leafId: string | null;
  hasLeafControl: boolean;
  displaced: Iterable<string | null>;
  inherited: Iterable<string>;
  claim: (leafId: string | null, order: number) => T;
  maskSuperseded: () => boolean;
  markInherited: (leafId: string) => void;
}): { active: T; flat: boolean } {
  // Only branches that were actually active keep a bill after an in-place cut.
  const active = params.claim(params.leafId, 0);
  let order = 1;
  for (const id of params.displaced) {
    params.claim(id, order++);
  }
  // A rewrite supersedes even an inherited bill, so build the mask over the full union.
  const hasSelected = params.maskSuperseded();
  const flat = !params.hasLeafControl && !hasSelected;
  for (const id of params.inherited) {
    params.markInherited(id);
  }
  return { active, flat };
}

function selectBilledTranscriptPaths<T extends Record<string, unknown>>(
  records: readonly T[],
  isUserTurn: (record: T) => boolean,
): BilledTranscriptPaths<T> {
  const tree = scanSessionTranscriptTree(records);
  let selected: T[] = [];
  const seen = new Set<T>();
  const inherited = new Set<T>();
  const userTurnOf = tree.hasLeafControl ? new Map<T, T>() : undefined;
  function* displacedLeaves() {
    for (const node of tree.nodes) {
      const displaced = billedDisplacedLeafId(node);
      if (displaced !== undefined) {
        yield displaced;
      }
    }
  }
  const { active: activeUserTurn, flat } = claimUsageBillingPaths({
    ...tree,
    displaced: displacedLeaves(),
    inherited: readInheritedThrough(records.find((record) => record.type === "session")),
    claim(leafId) {
      let userTurn: T | undefined;
      for (const node of selectSessionTranscriptTreePathNodes(tree, leafId)) {
        if (!seen.has(node.entry)) {
          seen.add(node.entry);
          selected.push(node.entry);
        }
        if (userTurnOf) {
          if (userTurn !== undefined && !userTurnOf.has(node.entry)) {
            userTurnOf.set(node.entry, userTurn);
          }
          if (isUserTurn(node.entry)) {
            userTurn = node.entry;
          }
        }
      }
      return userTurn;
    },
    maskSuperseded() {
      const superseded = new Set(
        selected.flatMap((record) => readNonBlankString(record.supersedesEntryId) ?? []),
      );
      if (superseded.size > 0) {
        selected = selected.filter((record) => {
          const id = readNonBlankString(record.id);
          return !id || !superseded.has(id);
        });
      }
      return selected.length > 0;
    },
    markInherited(leafId) {
      for (const node of selectSessionTranscriptTreePathNodes(tree, leafId)) {
        inherited.add(node.entry);
      }
    },
  });
  // Some legacy appenders emitted no IDs. With no reachable path or controls,
  // fall back to file order rather than dropping the transcript's usage.
  const billed = flat ? [...records] : selected;
  return {
    billed: inherited.size > 0 ? billed.filter((record) => !inherited.has(record)) : billed,
    userTurnOf,
    activeUserTurn,
    visibleLeafId: tree.leafId ?? undefined,
  };
}

/** Billed rows alone, for diagnostics that report counted history. */
export function selectBilledTranscriptEvents<T extends Record<string, unknown>>(
  records: readonly T[],
): T[] {
  return selectBilledTranscriptPaths(records, () => false).billed;
}

/** The billed usage rows of one full scan, with the canonical timing they need. */
export function selectBilledUsageEntries(
  records: readonly (Record<string, unknown> & { usageEntry: ParsedTranscriptEntry | null })[],
): {
  entries: ParsedTranscriptEntry[];
  timing?: UsageRollupTiming;
  visibleLeafId: string | undefined;
} {
  const { billed, userTurnOf, activeUserTurn, visibleLeafId } = selectBilledTranscriptPaths(
    records,
    (record) => record.usageEntry?.role === "user",
  );
  const charges = collectCompactionChargeTimes(records, (record) =>
    record.usageEntry?.timestamp?.getTime(),
  );
  const emitted = billed.flatMap((record) => {
    if (!record.usageEntry) {
      return [];
    }
    const chargedAt = charges.chargedAt(record);
    const entry =
      chargedAt === undefined
        ? record.usageEntry
        : { ...record.usageEntry, timestamp: new Date(chargedAt) };
    return [{ record, entry }];
  });
  const entries = emitted.map(({ entry }) => entry);
  if (!userTurnOf) {
    return { entries, visibleLeafId };
  }
  // Timing lookup must not keep processed usage entries alive during aggregation.
  const userTimestamps = new WeakMap<ParsedTranscriptEntry, number>();
  for (const { record, entry } of emitted) {
    const userTurn = userTurnOf.get(record)?.usageEntry?.timestamp?.getTime();
    if (userTurn !== undefined) {
      userTimestamps.set(entry, userTurn);
    }
  }
  const activeUserTimestamp = activeUserTurn?.usageEntry?.timestamp?.getTime();
  return {
    entries,
    visibleLeafId,
    timing: {
      userTimestamps,
      ...(activeUserTimestamp !== undefined ? { activeUserTimestamp } : {}),
    },
  };
}

/**
 * Fork, branched sessions and subagent parent forks copy history into a new transcript. The
 * header's `inheritedThrough` names copied events whose paths the source transcript (or its own
 * sources) already counts; those paths are dropped here. Copied events off them (an inactive
 * source branch) still count, because no source did. Paths follow the canonical transcript tree,
 * so leaf controls resolve to their targets.
 */
export function dropInheritedTranscriptEvents<T extends Record<string, unknown>>(
  records: readonly T[],
  selected: T[],
  preparedTree?: SessionTranscriptTree<T>,
): T[] {
  const through = readInheritedThrough(records.find((record) => record.type === "session"));
  if (through.length === 0) {
    return selected;
  }
  const tree = preparedTree ?? scanSessionTranscriptTree(records);
  const inherited = new Set<T>();
  for (const id of through) {
    for (const node of selectSessionTranscriptTreePathNodes(tree, id)) {
      inherited.add(node.entry);
    }
  }
  return inherited.size > 0 ? selected.filter((record) => !inherited.has(record)) : selected;
}
