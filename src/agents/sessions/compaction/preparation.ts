import {
  prepareCompactionEntries,
  type CompactionMessageProjection,
  type PreparationConstraints,
} from "../../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import type {
  CompactionPreparation,
  CompactionResult,
  CompactionSettings,
} from "../../../../packages/agent-core/src/harness/compaction/compaction.js";
import { selectUnplacedBackgroundResults } from "../../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  buildSessionContext,
  iterateSessionContextEntries,
  projectSessionContextMessage,
} from "../../../../packages/agent-core/src/harness/session/session.js";
import {
  isSyntheticMissingToolResult,
  isToolUseResultPairingCanonical,
  extractToolCallsFromAssistant,
} from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { CompactionError, Result } from "../../../../packages/agent-core/src/harness/types.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import { resolveAssistantMessagePhase } from "../../../shared/chat-message-content.js";
import { extractStoredAssistantText } from "../../tools/chat-history-text.js";
import { SAFETY_MARGIN, estimateCompactionHistoryTokens } from "../context-token-pressure.js";
import { preflightManualCompactionPreparation } from "../manual-compaction-preflight.js";
import type { SessionEntry } from "../session-manager-types.js";
import type {
  AgentCompactionPreparationOptions,
  CompactionRequestBudget,
} from "./preparation.types.js";
import {
  assertCompactionRequestCanFitFromTokens,
  estimateCompactedRequestTokens,
  resolveCompactionRetentionBudgetFromTokens,
} from "./request-budget.js";

type ProjectCompactionReplacement = (
  result: Pick<CompactionResult, "firstKeptEntryId" | "tokensBefore">,
  summary: string,
) => AgentMessage[];

type PreparedWork<P> = {
  status: "prepared";
  requestBudget: CompactionRequestBudget | undefined;
  pendingEntryIndex: number;
  pendingEntryId: string | undefined;
  requestTokenLimit: number | undefined;
  preparation: P;
};
type SkippedWork = { status: "skipped"; reason: string };
export type AgentCompactionWorkPreparation =
  | SkippedWork
  | (PreparedWork<CompactionPreparation> & {
      contextMessages: AgentMessage[];
      projectReplacement: ProjectCompactionReplacement;
    });

type WorkSource<E, P> = {
  isPendingUser: (entry: E, idempotencyKey: string | undefined) => boolean;
  historyEstimator: (budget: CompactionRequestBudget | undefined) => () => number;
  prepare: (
    settings: CompactionSettings,
    requestState?: "unresolved",
    constraints?: PreparationConstraints,
    budget?: CompactionRequestBudget,
  ) => Result<P | undefined, CompactionError>;
  emptyReplacementTokens: (preparation: P, budget: CompactionRequestBudget) => number;
  storedEntryBytes?: ReadonlyMap<string, number>;
};

export function measureStoredEntryBytes(entries: readonly SessionEntry[]): Map<string, number> {
  return new Map(
    entries.map((entry) => [entry.id, Buffer.byteLength(JSON.stringify(entry), "utf8") + 1]),
  );
}

function foregroundCut(entries: SessionEntry[], pendingId?: string) {
  const active = Array.from(iterateSessionContextEntries(entries));
  const limit = pendingId ? active.findIndex(({ entry }) => entry.id === pendingId) : active.length;
  const reply = active.findLastIndex(({ entry, placement }, index) => {
    if (index >= limit || placement || entry.type !== "message") {
      return false;
    }
    const { message } = entry;
    return (
      message.role === "assistant" &&
      message.stopReason === "stop" &&
      message.endTurn !== false &&
      !isTranscriptArtifactProvider(message.provider) &&
      resolveAssistantMessagePhase(message) !== "commentary" &&
      !extractToolCallsFromAssistant(message).length &&
      Boolean(extractStoredAssistantText(message)?.trim())
    );
  });
  const through = active[reply]?.entry;
  if (!through) {
    return undefined;
  }
  const prefix = active
    .slice(0, reply + 1)
    .flatMap((selected) => projectSessionContextMessage(selected) ?? []);
  if (
    !isToolUseResultPairingCanonical(prefix) ||
    prefix.some((message) => message.role === "toolResult" && isSyntheticMissingToolResult(message))
  ) {
    return undefined;
  }
  const start = entries.indexOf(through) + 1;
  const pending = selectUnplacedBackgroundResults(entries)[0];
  if (pending && entries.indexOf(pending) < start) {
    return undefined;
  }
  return reply + 1 < active.length || pending ? entries[start]?.id : null;
}

export function prepareAgentCompactionWork(
  pathEntries: SessionEntry[],
  options: AgentCompactionPreparationOptions,
  onMessageProjection?: CompactionMessageProjection,
): AgentCompactionWorkPreparation {
  const cut = options.freshStart
    ? foregroundCut(pathEntries, options.pendingUserEntryId)
    : undefined;
  if (options.freshStart && cut === undefined) {
    return { status: "skipped", reason: "No safe foreground cut" };
  }
  let contextMessages: AgentMessage[] = [];
  const projectReplacement = createCompactionReplacementProjector(pathEntries, options.itemId);
  const work = prepareAgentCompactionSource(
    pathEntries,
    options.minimumTail
      ? { ...options, settings: { ...options.settings, keepRecentTokens: 0 } }
      : options,
    {
      ...(options.historyGuard
        ? {
            storedEntryBytes:
              options.historyGuard.entryBytes ?? measureStoredEntryBytes(pathEntries),
          }
        : {}),
      isPendingUser: (entry, key) =>
        entry.type === "message" &&
        entry.message.role === "user" &&
        (options.pendingUserEntryId
          ? entry.id === options.pendingUserEntryId
          : "idempotencyKey" in entry.message && entry.message.idempotencyKey === key),
      historyEstimator: (budget) => {
        contextMessages = budget ? buildSessionContext(pathEntries).messages : [];
        return () => estimateCompactionHistoryTokens(contextMessages, budget);
      },
      prepare: (settings, state, constraints, budget) =>
        prepareCompactionEntries(
          pathEntries,
          settings,
          state,
          constraints
            ? {
                ...constraints,
                ...(cut !== undefined
                  ? { freshStart: { firstKeptEntryId: cut, emptyTailEntryId: options.itemId } }
                  : {}),
                budget:
                  constraints.budget && budget
                    ? {
                        ...constraints.budget,
                        estimateTokens: (message: AgentMessage) =>
                          estimateCompactionHistoryTokens([message], budget),
                      }
                    : undefined,
              }
            : undefined,
          onMessageProjection,
        ),
      emptyReplacementTokens: (preparation, budget) =>
        estimateCompactedRequestTokens(projectReplacement(preparation, ""), budget),
    },
  );
  return work.status === "prepared" ? { ...work, contextMessages, projectReplacement } : work;
}

function prepareAgentCompactionSource<
  E extends { id: string; type: string },
  P extends Pick<CompactionPreparation, "firstKeptEntryId" | "tokensBefore" | "summaryTokenBudget">,
>(
  pathEntries: readonly E[],
  options: AgentCompactionPreparationOptions,
  source: WorkSource<E, P>,
): SkippedWork | PreparedWork<P> {
  const { requestBudget } = options;
  const maxStoredBytes = options.historyGuard
    ? Math.ceil(options.historyGuard.maxBytes * 0.8) - 1 - options.historyGuard.checkpointBytes
    : 0;
  const storedHistory =
    options.historyGuard && source.storedEntryBytes
      ? {
          maxBytes: maxStoredBytes,
          targetBytes: Math.min(maxStoredBytes, Math.floor(options.historyGuard.maxBytes * 0.2)),
          maxEvents: Math.ceil(options.historyGuard.maxEvents * 0.8) - 1 - 4,
          entryBytes: source.storedEntryBytes,
          emptyTailEntryId: options.itemId,
        }
      : undefined;
  if (storedHistory && (storedHistory.maxBytes < 0 || storedHistory.maxEvents < 0)) {
    throw new Error("The checkpoint cannot fit within the stored history guard.");
  }
  const pendingUserIdempotencyKey = requestBudget?.pendingTokens
    ? requestBudget.pendingUserIdempotencyKey
    : undefined;
  const pendingEntryIndex =
    options.pendingUserEntryId || pendingUserIdempotencyKey
      ? pathEntries.findLastIndex((entry) => source.isPendingUser(entry, pendingUserIdempotencyKey))
      : -1;
  if (options.pendingUserEntryId && pendingEntryIndex < 0) {
    throw new Error("Compaction cannot find the admitted pending user request.");
  }
  const historyTokens = source.historyEstimator(requestBudget);
  assertCompactionRequestCanFitFromTokens(historyTokens, requestBudget, true);
  const retention = requestBudget
    ? resolveCompactionRetentionBudgetFromTokens(requestBudget, historyTokens)
    : undefined;
  const requestBoundaryEntryId = options.requestFromEntryId ?? pathEntries[pendingEntryIndex]?.id;
  let preparation: P | undefined;
  if (
    options.mode === "manual" &&
    !options.requestState &&
    pendingEntryIndex < 0 &&
    !requestBudget
  ) {
    const preflight = preflightManualCompactionPreparation(
      options.settings,
      pathEntries.at(-1)?.type,
      (settings) => source.prepare(settings),
    );
    if (!preflight.compactable) {
      throw new Error(preflight.reason);
    }
    preparation = preflight.preparation;
  } else {
    const result = source.prepare(
      options.settings,
      pendingUserIdempotencyKey && pendingEntryIndex < 0 ? undefined : options.requestState,
      requestBudget || requestBoundaryEntryId || options.historyGuard || options.freshStart
        ? {
            ...(storedHistory ? { storedHistory } : {}),
            ...(requestBoundaryEntryId
              ? {
                  requestBoundary: {
                    entryId: requestBoundaryEntryId,
                    preserve: pathEntries[pendingEntryIndex]?.id === requestBoundaryEntryId,
                  },
                }
              : {}),
            ...(retention ? { budget: retention } : {}),
          }
        : undefined,
      requestBudget,
    );
    if (!result.ok) {
      throw result.error;
    }
    preparation = result.value;
  }
  if (preparation && options.historyGuard) {
    const summaryTokenLimit = Math.floor(
      (options.historyGuard.maxBytes * 0.8 - options.historyGuard.checkpointBytes - 1024) / 24,
    );
    preparation.summaryTokenBudget = Math.min(
      preparation.summaryTokenBudget ?? Infinity,
      summaryTokenLimit,
    );
  }
  if (!preparation) {
    assertCompactionRequestCanFitFromTokens(historyTokens, requestBudget, false);
    return { status: "skipped", reason: "Nothing to compact (session too small)" };
  }
  let requestTokenLimit: number | undefined;
  if (requestBudget && retention) {
    const emptyRequestTokens = source.emptyReplacementTokens(preparation, requestBudget);
    requestTokenLimit = retention.replacementLimit(emptyRequestTokens);
    const remaining = requestTokenLimit - emptyRequestTokens;
    preparation.summaryTokenBudget = Math.min(
      preparation.summaryTokenBudget ?? Infinity,
      Math.floor(remaining / SAFETY_MARGIN) - 1,
    );
  }
  return {
    status: "prepared",
    requestBudget,
    pendingEntryIndex,
    pendingEntryId: pathEntries[pendingEntryIndex]?.id,
    requestTokenLimit,
    preparation,
  };
}

function createCompactionReplacementProjector(
  pathEntries: SessionEntry[],
  itemId: string,
): ProjectCompactionReplacement {
  return (result: Pick<CompactionResult, "firstKeptEntryId" | "tokensBefore">, summary: string) =>
    buildSessionContext([
      ...pathEntries,
      {
        ...result,
        type: "compaction",
        id: itemId,
        parentId: pathEntries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        summary,
      },
    ]).messages;
}
