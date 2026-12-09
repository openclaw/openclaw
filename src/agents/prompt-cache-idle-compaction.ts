import { iterateSessionContextEntries } from "../../packages/agent-core/src/harness/session/session.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { sameTranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import {
  findSessionTranscriptPrefixAnchor,
  matchesSessionTranscriptAddress,
} from "../config/sessions/transcript-store-identity.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "./prompt-cache-keep-warm-candidates.js";
import { sessionManagerReadMessageAnchor } from "./sessions/session-manager-message-anchor.js";
import { sessionManagerReadPersistedCompaction } from "./sessions/session-manager-view-types.js";
import type { SessionEntry, SessionManager } from "./sessions/session-manager.js";

export function resolveIdleCompactionSource(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
) {
  const scope = manager.getSessionTarget();
  if (matchesSessionTranscriptAddress(scope, idle.source)) {
    return scope;
  }
  const lastMessage = manager.getBranch().findLast((entry) => entry.type === "message");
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
): boolean {
  const anchorIndex = findSessionTranscriptPrefixAnchor(idle.source, {
    sessionId: manager.getSessionId(),
    version: manager.getTranscriptSnapshotVersion(),
    branch,
  });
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
          entry.type === "model_change" ||
          (entry.type === "message" && entry.message.role !== "user"),
      )
  );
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
  const branch = manager.getBranch();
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

export function settleIdleCompactionAppend(idle: PromptCacheIdleCompaction, unselected = false) {
  promptCacheKeepWarmState.held.settleAppend(idle);
  if (unselected) {
    promptCacheKeepWarmState.held.discard(
      promptCacheKeepWarmCandidateKey(idle.source.agentId, idle.source.sessionKey),
      idle,
    );
  }
}
