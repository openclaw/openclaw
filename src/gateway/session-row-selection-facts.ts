import { isDeepStrictEqual } from "node:util";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import { sessionActivityTimestamp } from "../shared/session-activity-timestamp.js";
import type { readSessionListSelectionFacts } from "./session-list-target.js";

export type SelectionRow = {
  key: string;
  agentId: string;
  storeTarget: SessionStoreTarget;
  entry: SessionEntry;
  selection: ReturnType<typeof readSessionListSelectionFacts>;
  hasBoard?: boolean;
  generation: string | symbol;
  selectionFactsRevision?: object;
};

const presentationFields = new Set<string>([
  "activeWriterRunId",
  "idleSummary",
  "activitySummary",
  "sessionDiffBaseline",
  "sessionDiffBaselineCapture",
  "pendingFinalDelivery",
  "contextBudgetStatus",
  "abortedLastRun",
  "startedAt",
  "inputTokens",
  "outputTokens",
  "cacheRead",
  "cacheWrite",
  "cacheUnmeasuredInput",
  "estimatedCostUsd",
  "costStatus",
  "contextTokens",
  "contextTokensSource",
  "totalTokens",
  "totalTokensFresh",
  "totalTokensVersion",
  "usageReport",
] satisfies (keyof SelectionRow["entry"])[]);

export function sameSelectionFacts(previous: SelectionRow, next: SelectionRow) {
  if (
    previous.key !== next.key ||
    previous.agentId !== next.agentId ||
    previous.storeTarget.storePath !== next.storeTarget.storePath ||
    previous.generation !== next.generation ||
    previous.hasBoard !== next.hasBoard ||
    previous.entry.updatedAt !== next.entry.updatedAt ||
    !isDeepStrictEqual(previous.selection, next.selection)
  ) {
    return false;
  }
  if (previous.entry === next.entry) {
    return true;
  }
  // Goal summaries in search text read token usage, so usage is a selection fact for goal rows.
  if (
    (previous.entry.goal || next.entry.goal) &&
    (previous.entry.totalTokens !== next.entry.totalTokens ||
      previous.entry.totalTokensFresh !== next.entry.totalTokensFresh ||
      previous.entry.totalTokensVersion !== next.entry.totalTokensVersion)
  ) {
    return false;
  }
  return sameSelectionEntry(previous.entry, next.entry);
}

export function sameActivityFacetFacts(previous: SelectionRow, next: SelectionRow) {
  const before = previous.entry;
  const after = next.entry;
  return (
    previous.agentId === next.agentId &&
    previous.storeTarget.storePath === next.storeTarget.storePath &&
    before.visibility === after.visibility &&
    before.createdVia === after.createdVia &&
    before.incognito === after.incognito &&
    sessionActivityTimestamp(before) === sessionActivityTimestamp(after) &&
    before.participantCount === after.participantCount &&
    isDeepStrictEqual(previous.selection, next.selection) &&
    isDeepStrictEqual(before.createdActor, after.createdActor) &&
    isDeepStrictEqual(before.owner?.actor, after.owner?.actor) &&
    (before.participants === after.participants ||
      (before.participants?.length === after.participants?.length &&
        before.participants?.every(({ identity }, index) =>
          isDeepStrictEqual(identity, after.participants?.[index]?.identity),
        ) === true))
  );
}

function sameSelectionEntry<T extends object>(before: T, after: T) {
  for (const field in before) {
    if (Object.hasOwn(before, field) && !presentationFields.has(field)) {
      if (
        !Object.prototype.propertyIsEnumerable.call(after, field) ||
        !isDeepStrictEqual(before[field], after[field])
      ) {
        return false;
      }
    }
  }
  for (const field in after) {
    if (
      Object.hasOwn(after, field) &&
      !presentationFields.has(field) &&
      !Object.prototype.propertyIsEnumerable.call(before, field)
    ) {
      return false;
    }
  }
  return true;
}
