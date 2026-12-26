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
import { buildSessionContext } from "../../../../packages/agent-core/src/harness/session/session.js";
import type { CompactionError, Result } from "../../../../packages/agent-core/src/harness/types.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import { SAFETY_MARGIN, estimateCompactionHistoryTokens } from "../context-token-pressure.js";
import { preflightManualCompactionPreparation } from "../manual-compaction-preflight.js";
import type { SessionEntry } from "../session-manager-types.js";
import { CHECKPOINT_BUDGET_TOKENS } from "./checkpoint.js";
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

export function prepareAgentCompactionWork(
  pathEntries: SessionEntry[],
  options: AgentCompactionPreparationOptions,
  onMessageProjection?: CompactionMessageProjection,
): AgentCompactionWorkPreparation {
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
  const storedHistory =
    options.historyGuard && source.storedEntryBytes
      ? {
          maxBytes:
            Math.ceil(options.historyGuard.maxBytes * 0.8) -
            1 -
            options.historyGuard.checkpointBytes,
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
  const keepTailBudget = options.keepConfiguredTail ? requestBudget : undefined;
  const cutTailBudget = keepTailBudget ? undefined : requestBudget;
  assertCompactionRequestCanFitFromTokens(historyTokens, cutTailBudget, true);
  const retention = cutTailBudget
    ? resolveCompactionRetentionBudgetFromTokens(cutTailBudget, historyTokens)
    : undefined;
  const tailBudget =
    retention ?? (keepTailBudget ? { maxTokens: Infinity, reserveTokens: 0 } : undefined);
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
      requestBudget || requestBoundaryEntryId || options.historyGuard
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
            ...(tailBudget ? { budget: tailBudget } : {}),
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
    assertCompactionRequestCanFitFromTokens(historyTokens, cutTailBudget, false);
    return { status: "skipped", reason: "Nothing to compact (session too small)" };
  }
  let requestTokenLimit: number | undefined;
  if (keepTailBudget) {
    requestTokenLimit = keepTailBudget.contextWindow - keepTailBudget.reserveTokens;
    const room = requestTokenLimit - source.emptyReplacementTokens(preparation, keepTailBudget);
    const summaryTokenBudget = Math.floor(room / SAFETY_MARGIN) - 1;
    if (summaryTokenBudget < CHECKPOINT_BUDGET_TOKENS) {
      return { status: "skipped", reason: "Nothing to compact beside the recent messages to keep" };
    }
    preparation.summaryTokenBudget = summaryTokenBudget;
  }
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
