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
  const supersedes = readNonBlankString(event.supersedesEntryId);
  if (supersedes) {
    record.supersedesEntryId = supersedes;
  }
  if (carriesCompactionSummaryUsage(event)) {
    record.compactionCharge = true;
  }
}

type BilledTranscriptPaths<T> = {
  billed: T[];
  userTurnOf?: ReadonlyMap<T, T>;
  activeUserTurn?: T;
  visibleLeafId: string | undefined;
};

export function billedDisplacedLeafId(
  node: SessionTranscriptTreeNode<unknown>,
): string | null | undefined {
  return isSessionTranscriptLeafControl(node.entry) && node.entry.billsDisplaced === true
    ? node.displacedLeafId
    : undefined;
}

export function claimUsageBillingPaths<T>(params: {
  leafId: string | null;
  hasLeafControl: boolean;
  displaced: Iterable<string | null>;
  inherited: Iterable<string>;
  claim: (leafId: string | null, order: number) => T;
  maskSuperseded: () => boolean;
  markInherited: (leafId: string) => void;
  markInheritedCopies: () => void;
}): { active: T; flat: boolean } {
  const active = params.claim(params.leafId, 0);
  let order = 1;
  for (const id of params.displaced) {
    params.claim(id, order++);
  }
  const hasSelected = params.maskSuperseded();
  const flat = !params.hasLeafControl && !hasSelected;
  let inherited = false;
  for (const id of params.inherited) {
    params.markInherited(id);
    inherited = true;
  }
  if (inherited) {
    params.markInheritedCopies();
  }
  return { active, flat };
}

function addInheritedCopies<T extends Record<string, unknown>>(
  records: readonly T[],
  inherited: Set<T>,
): void {
  const ids = new Set<string>();
  for (const record of inherited) {
    const id = readNonBlankString(record.id);
    if (id) {
      ids.add(id);
    }
  }
  for (const record of records) {
    const supersedes = readNonBlankString(record.supersedesEntryId);
    if (supersedes && ids.has(supersedes)) {
      inherited.add(record);
      const id = readNonBlankString(record.id);
      if (id) {
        ids.add(id);
      }
    }
  }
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
    markInheritedCopies() {
      addInheritedCopies(records, inherited);
    },
  });
  const billed = flat ? [...records] : selected;
  return {
    billed: inherited.size > 0 ? billed.filter((record) => !inherited.has(record)) : billed,
    userTurnOf,
    activeUserTurn,
    visibleLeafId: tree.leafId ?? undefined,
  };
}

export function selectBilledTranscriptEvents<T extends Record<string, unknown>>(
  records: readonly T[],
): T[] {
  return selectBilledTranscriptPaths(records, () => false).billed;
}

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
  if (inherited.size === 0) {
    return selected;
  }
  addInheritedCopies(records, inherited);
  return selected.filter((record) => !inherited.has(record));
}
