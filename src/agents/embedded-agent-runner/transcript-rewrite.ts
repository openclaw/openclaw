import { setImmediate as nextTurn } from "node:timers/promises";
import { readBackgroundResultPlacement } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { readImageOmissions } from "../../../packages/agent-core/src/harness/session/image-omission.js";
import type {
  TranscriptRewriteReplacement,
  TranscriptRewriteResult,
} from "../../context-engine/types.js";
import type { AgentMessage } from "../runtime/index.js";
import { getRawSessionAppendMessageAsync } from "../session-raw-append-message.js";
import {
  sessionManagerOmitsReplacedMessages,
  sessionManagerReadTranscriptBranch,
} from "../sessions/session-manager-view-types.js";
import type { SessionManager } from "../sessions/session-manager.js";

type SessionBranchEntry = ReturnType<SessionManager["getBranch"]>[number];
type RewriteMessageAppender = (
  message: Parameters<SessionManager["appendMessageAsync"]>[0],
) => Promise<string>;

function unchangedRewrite(reason: string): TranscriptRewriteResult {
  return { changed: false, bytesFreed: 0, rewrittenEntries: 0, reason };
}

function findTranscriptRewriteMatches(
  branch: readonly SessionBranchEntry[],
  replacementsById: ReadonlyMap<string, AgentMessage>,
): { matchedIndices: number[]; bytesFreed: number } {
  const matchedIndices: number[] = [];
  let bytesFreed = 0;

  for (const [index, entry] of branch.entries()) {
    if (entry.type !== "message") {
      continue;
    }
    const replacement = replacementsById.get(entry.id);
    if (!replacement) {
      continue;
    }
    const originalJson = JSON.stringify(entry.message);
    const replacementJson = JSON.stringify(replacement);
    if (originalJson === replacementJson) {
      continue;
    }
    matchedIndices.push(index);
    bytesFreed += Math.max(0, Buffer.byteLength(originalJson) - Buffer.byteLength(replacementJson));
  }

  return { matchedIndices, bytesFreed };
}

function remapEntryId(
  entryId: string | null | undefined,
  rewrittenEntryIds: ReadonlyMap<string, string>,
): string | null {
  return entryId ? (rewrittenEntryIds.get(entryId) ?? entryId) : null;
}

async function appendBranchEntry(params: {
  sessionManager: SessionManager;
  entry: SessionBranchEntry;
  rewrittenEntryIds: ReadonlyMap<string, string>;
  appendMessage: RewriteMessageAppender;
  replacement?: AgentMessage;
}): Promise<string> {
  const { sessionManager, entry, rewrittenEntryIds, appendMessage } = params;
  switch (entry.type) {
    case "message": {
      const message = (params.replacement ?? entry.message) as Parameters<
        typeof sessionManager.appendMessage
      >[0];
      return appendMessage(message);
    }
    case "compaction": {
      const { __openclaw: identity } = entry;
      return sessionManager.appendCompactionAsync(
        entry.summary,
        remapEntryId(entry.firstKeptEntryId, rewrittenEntryIds) ?? entry.firstKeptEntryId,
        entry.tokensBefore,
        entry.details,
        entry.fromHook,
        { runId: identity?.runId, ...identity },
        entry.tokensAfter,
      );
    }
    case "reset":
      return sessionManager.appendResetBoundaryAsync(
        entry.reason,
        entry.firstKeptEntryId
          ? (remapEntryId(entry.firstKeptEntryId, rewrittenEntryIds) ?? entry.firstKeptEntryId)
          : undefined,
      );
    case "thinking_level_change":
      return sessionManager.appendThinkingLevelChange(entry.thinkingLevel);
    case "model_change":
      return sessionManager.appendModelChange(entry.provider, entry.modelId);
    case "custom": {
      const placement = readBackgroundResultPlacement(entry);
      const omissions = readImageOmissions(entry);
      return sessionManager.appendCustomEntryAsync(
        entry.customType,
        placement
          ? {
              afterEntryId: remapEntryId(placement.afterEntryId, rewrittenEntryIds),
              resultEntryIds: placement.resultEntryIds.map((id) => rewrittenEntryIds.get(id) ?? id),
            }
          : omissions.length
            ? {
                omissions: omissions.map((omission) =>
                  Object.assign(omission, {
                    id: rewrittenEntryIds.get(omission.id) ?? omission.id,
                  }),
                ),
              }
            : entry.data,
      );
    }
    case "custom_message":
      return sessionManager.appendCustomMessageEntryAsync(
        entry.customType,
        entry.content,
        entry.display,
        entry.details,
      );
    case "session_info":
      return sessionManager.appendSessionInfoAsync(entry.name || "");
    case "branch_summary":
      return sessionManager.branchWithSummaryAsync(
        remapEntryId(entry.parentId, rewrittenEntryIds),
        entry.summary,
        entry.details,
        entry.fromHook,
      );
    default:
      return sessionManager.appendLabelChangeAsync(
        remapEntryId(entry.targetId, rewrittenEntryIds) ?? entry.targetId,
        entry.label,
      );
  }
}

export async function rewriteTranscriptEntriesInSessionManager(params: {
  sessionManager: SessionManager;
  replacements: TranscriptRewriteReplacement[];
}): Promise<TranscriptRewriteResult> {
  const replacementsById = new Map(
    params.replacements
      .filter((replacement) => replacement.entryId.trim().length > 0)
      .map((replacement) => [replacement.entryId, replacement.message]),
  );
  if (replacementsById.size === 0) {
    return unchangedRewrite("no replacements requested");
  }

  const loadedBranch = params.sessionManager[sessionManagerReadTranscriptBranch]();
  if (loadedBranch.length === 0) {
    return unchangedRewrite("empty session");
  }

  const loadedIds = new Set(loadedBranch.map((entry) => entry.id));
  const loadedMatches = findTranscriptRewriteMatches(loadedBranch, replacementsById);
  if (
    loadedMatches.matchedIndices.length === 0 &&
    (!params.sessionManager[sessionManagerOmitsReplacedMessages]() ||
      [...replacementsById.keys()].every((id) => loadedIds.has(id)))
  ) {
    return unchangedRewrite("no changed matching message entries");
  }

  const rewrite = await params.sessionManager.prepareTranscriptRewriteAsync();
  const rewriteManager = rewrite.sessionManager;
  const branch = rewriteManager[sessionManagerReadTranscriptBranch]();
  const kept = branch.filter((entry) => loadedIds.has(entry.id));
  if (
    branch.at(-1)?.id !== loadedBranch.at(-1)?.id ||
    kept.length !== loadedBranch.length ||
    kept.some((entry, index) => entry.id !== loadedBranch[index]?.id)
  ) {
    throw new Error("Session transcript changed before rewrite preparation");
  }
  const { matchedIndices, bytesFreed } =
    branch.length === loadedBranch.length
      ? loadedMatches
      : findTranscriptRewriteMatches(branch, replacementsById);

  if (matchedIndices.length === 0) {
    return unchangedRewrite("no changed matching message entries");
  }

  const firstMatchedIndex = matchedIndices.at(0);
  const firstMatchedEntry =
    firstMatchedIndex === undefined ? undefined : branch.at(firstMatchedIndex);
  if (!firstMatchedEntry || firstMatchedEntry.type !== "message") {
    return unchangedRewrite("invalid first rewrite target");
  }

  if (!firstMatchedEntry.parentId) {
    await rewriteManager.resetLeafAsync();
  } else {
    await rewriteManager.branchAsync(firstMatchedEntry.parentId);
  }

  const rawAppendMessage = getRawSessionAppendMessageAsync(rewriteManager);
  const appendMessage: RewriteMessageAppender = async (message) => {
    const entryId = await rawAppendMessage(message, { idempotencyLookup: "caller-checked" });
    if (entryId === undefined) {
      throw new Error("Transcript rewrite message was not appended");
    }
    return entryId;
  };
  const rewrittenEntryIds = new Map<string, string>();
  let turnStartedAt = performance.now();
  for (const entry of branch.slice(firstMatchedIndex)) {
    const newEntryId = await appendBranchEntry({
      sessionManager: rewriteManager,
      entry,
      rewrittenEntryIds,
      appendMessage,
      replacement: entry.type === "message" ? replacementsById.get(entry.id) : undefined,
    });
    rewrittenEntryIds.set(entry.id, newEntryId);
    if (performance.now() - turnStartedAt >= 4) {
      await nextTurn();
      turnStartedAt = performance.now();
    }
  }

  await rewrite.commit(rewrittenEntryIds);

  return {
    changed: true,
    bytesFreed,
    rewrittenEntries: matchedIndices.length,
  };
}
