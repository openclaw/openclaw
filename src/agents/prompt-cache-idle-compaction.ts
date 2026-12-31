import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { iterateSessionContextEntries } from "../../packages/agent-core/src/harness/session/session.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { transcriptEventContextEligibility } from "../config/sessions/session-transcript-projection-append.js";
import { isSessionTranscriptReplayMetadataType } from "../config/sessions/session-transcript-replay.types.js";
import { sameTranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import {
  findSessionTranscriptPrefixAnchor,
  matchesSessionTranscriptAddress,
} from "../config/sessions/transcript-store-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PromptCacheIdleCompaction } from "./prompt-cache-keep-warm-candidates.js";
import { sessionManagerReadMessageAnchor } from "./sessions/session-manager-message-anchor.js";
import {
  sessionManagerReadPersistedCompaction,
  sessionManagerReadTranscriptBranch,
} from "./sessions/session-manager-view-types.js";
import type { SessionEntry, SessionManager } from "./sessions/session-manager.js";

/** From this prompt size a cold return costs enough to compact it. */
export const IDLE_COMPACTION_MIN_PROMPT_TOKENS = 150_000;

const EARLY_SUMMARY_LEAD_TOKENS = 60_000;

export function resolveCompactionTrigger(contextWindow: number, reserveTokens = 0): number {
  return Math.max(
    1,
    resolveCompactionThreshold({
      contextWindowTokens: contextWindow,
      reserveTokensFloor: reserveTokens,
    }),
  );
}

export function resolveEarlySummaryLead(contextWindow: number): number {
  return Math.min(EARLY_SUMMARY_LEAD_TOKENS, Math.floor(contextWindow * 0.15));
}

export function coversCompactionTrigger(tokensBefore: number, trigger: number): boolean {
  return tokensBefore >= trigger / 2;
}

/** Ordinary history reads omit metadata and excluded entries, so kept history must not start there. */
export function canStartKeptHistory(entry: SessionEntry): boolean {
  return (
    transcriptEventContextEligibility(entry) === 1 &&
    (entry.type !== "custom" ||
      !isSessionTranscriptReplayMetadataType(entry.type, entry.customType))
  );
}

/** Settings under which no held idle summary may be read, applied or kept. */
export function isIdleSummaryDisabled(config: OpenClawConfig | undefined): boolean {
  const defaults = config?.agents?.defaults;
  return (
    defaults?.compaction?.enabled === false ||
    defaults?.compaction?.idle === false ||
    defaults?.promptCacheKeepWarm === false
  );
}

export function isBackgroundSummaryDisabled(config: OpenClawConfig | undefined): boolean {
  return (
    isIdleSummaryDisabled(config) || config?.agents?.defaults?.compaction?.keepRecentTokens === 0
  );
}

/**
 * The summary's source as `scope` addresses it. A logical store locator is resolved through the
 * store, so a runner that opened the session by its locator still matches the physical source.
 */
export function resolveIdleCompactionSource(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
  scope = manager.getSessionTarget(),
) {
  if (matchesSessionTranscriptAddress(scope, idle.source)) {
    return scope;
  }
  const lastMessage = manager[sessionManagerReadTranscriptBranch]().findLast(
    (entry) => entry.type === "message",
  );
  const receipt = manager[sessionManagerReadMessageAnchor](lastMessage?.id);
  if (matchesSessionTranscriptAddress(receipt, idle.source)) {
    return receipt;
  }
  return scope
    ? readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: idle.source.entryId }, signal).then(
        (anchor) => (sameTranscriptEntryAnchor(idle.source, anchor) ? anchor : undefined),
      )
    : undefined;
}

export function matchesIdleCompactionHistory(
  idle: PromptCacheIdleCompaction,
  scope: SessionTranscriptRuntimeTarget | undefined,
  manager: SessionManager,
  branch: readonly SessionEntry[],
  laterReplies = false,
): boolean {
  const version = manager.getTranscriptSnapshotVersion();
  const generation = version?.generation;
  const anchorIndex = findSessionTranscriptPrefixAnchor(
    generation && idle.earlierGenerations?.has(generation)
      ? { ...idle.source, generation }
      : idle.source,
    { sessionId: manager.getSessionId(), version, branch },
  );
  if (anchorIndex < 0) {
    return false;
  }
  if (!matchesSessionTranscriptAddress(scope, idle.source)) {
    const latestMessage = branch.findLast((entry) => entry.type === "message");
    const receipt = manager[sessionManagerReadMessageAnchor](latestMessage?.id);
    if (!matchesSessionTranscriptAddress(receipt, idle.source)) {
      return false;
    }
  }
  const firstKeptIndex = branch.findIndex((entry) => entry.id === idle.result.firstKeptEntryId);
  return (
    firstKeptIndex >= 0 &&
    firstKeptIndex <= anchorIndex &&
    !branch
      .slice(anchorIndex + 1)
      .some(
        (entry) =>
          entry.type === "compaction" ||
          entry.type === "reset" ||
          (!laterReplies &&
            (entry.type === "model_change" ||
              (entry.type === "message" && entry.message.role !== "user"))),
      )
  );
}

/**
 * Whether another model's switch view may read this held summary: its history is still the
 * branch's prefix (later replies allowed), with the source resolved through the store so a
 * session opened by its logical locator matches the physical source.
 */
export async function readsForeignIdleSummary(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
  scope = manager.getSessionTarget(),
  laterReplies = true,
): Promise<boolean> {
  const source = await resolveIdleCompactionSource(idle, manager, signal, scope);
  return (
    source !== undefined &&
    matchesIdleCompactionHistory(
      idle,
      source,
      manager,
      manager[sessionManagerReadTranscriptBranch](),
      laterReplies,
    )
  );
}

/** Whether its own model's next request can still commit this held summary. */
export function appliesOwnIdleSummary(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
  scope = manager.getSessionTarget(),
): Promise<boolean> {
  return readsForeignIdleSummary(idle, manager, signal, scope, false);
}

export async function resolveIdleCompactionAppend(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
) {
  const pending = idle.pendingAppend;
  if (!pending) {
    return undefined;
  }
  const unchanged = pending.before.isCurrent(manager);
  const branch = manager[sessionManagerReadTranscriptBranch]();
  const original = branch.findLast((entry) => {
    if (entry.type !== "compaction") {
      return false;
    }
    const { __openclaw: metadata } = entry;
    return metadata?.itemId === pending.itemId;
  });
  if (original?.type === "compaction") {
    const effective = iterateSessionContextEntries(branch).next().value?.entry;
    return original === effective ? original : ("unselected" as const);
  }
  return unchanged
    ? ("absent" as const)
    : manager[sessionManagerReadPersistedCompaction](pending.itemId, signal);
}
