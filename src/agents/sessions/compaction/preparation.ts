import {
  prepareCompactionEntries,
  type CompactionMessageProjection,
} from "../../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import type {
  CompactionPreparation,
  CompactionResult,
} from "../../../../packages/agent-core/src/harness/compaction/compaction.js";
import { buildSessionContext } from "../../../../packages/agent-core/src/harness/session/session.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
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

export type AgentCompactionWorkPreparation =
  | { status: "skipped"; reason: string }
  | {
      status: "prepared";
      requestBudget: CompactionRequestBudget | undefined;
      pendingEntryIndex: number;
      pendingEntryId: string | undefined;
      requestTokenLimit: number | undefined;
      preparation: CompactionPreparation;
      contextMessages: AgentMessage[];
      projectReplacement: ProjectCompactionReplacement;
    };

export function prepareAgentCompactionWork(
  pathEntries: SessionEntry[],
  options: AgentCompactionPreparationOptions,
  onMessageProjection?: CompactionMessageProjection,
): AgentCompactionWorkPreparation {
  const effectiveSettings = options.minimumTail
    ? { ...options.settings, keepRecentTokens: 0 }
    : options.settings;
  const projectReplacement = createCompactionReplacementProjector(pathEntries, options.itemId);
  const { requestBudget } = options;
  const pendingUserIdempotencyKey = requestBudget?.pendingTokens
    ? requestBudget.pendingUserIdempotencyKey
    : undefined;
  const pendingEntryIndex =
    options.pendingUserEntryId || pendingUserIdempotencyKey
      ? pathEntries.findLastIndex(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            (options.pendingUserEntryId
              ? entry.id === options.pendingUserEntryId
              : "idempotencyKey" in entry.message &&
                entry.message.idempotencyKey === pendingUserIdempotencyKey),
        )
      : -1;
  if (options.pendingUserEntryId && pendingEntryIndex < 0) {
    throw new Error("Compaction cannot find the admitted pending user request.");
  }
  const contextMessages = requestBudget ? buildSessionContext(pathEntries).messages : [];
  const historyTokens = () => estimateCompactionHistoryTokens(contextMessages, requestBudget);
  assertCompactionRequestCanFitFromTokens(historyTokens, requestBudget, true);
  const retention = requestBudget
    ? resolveCompactionRetentionBudgetFromTokens(requestBudget, historyTokens)
    : undefined;
  const requestBoundaryEntryId = options.requestFromEntryId ?? pathEntries[pendingEntryIndex]?.id;
  let preparation: CompactionPreparation | undefined;
  if (
    options.mode === "manual" &&
    !options.requestState &&
    pendingEntryIndex < 0 &&
    !requestBudget
  ) {
    const preflight = preflightManualCompactionPreparation(
      effectiveSettings,
      pathEntries.at(-1)?.type,
      (settings) =>
        prepareCompactionEntries(pathEntries, settings, undefined, undefined, onMessageProjection),
    );
    if (!preflight.compactable) {
      throw new Error(preflight.reason);
    }
    preparation = preflight.preparation;
  } else {
    const result = prepareCompactionEntries(
      pathEntries,
      effectiveSettings,
      pendingUserIdempotencyKey && pendingEntryIndex < 0 ? undefined : options.requestState,
      requestBudget || requestBoundaryEntryId
        ? {
            ...(requestBoundaryEntryId
              ? {
                  requestBoundary: {
                    entryId: requestBoundaryEntryId,
                    preserve: pathEntries[pendingEntryIndex]?.id === requestBoundaryEntryId,
                  },
                }
              : {}),
            ...(retention && requestBudget
              ? {
                  budget: {
                    ...retention,
                    estimateTokens: (message: AgentMessage) =>
                      estimateCompactionHistoryTokens([message], requestBudget),
                  },
                }
              : {}),
          }
        : undefined,
      onMessageProjection,
    );
    if (!result.ok) {
      throw result.error;
    }
    preparation = result.value;
  }
  if (!preparation) {
    assertCompactionRequestCanFitFromTokens(historyTokens, requestBudget, false);
    return { status: "skipped", reason: "Nothing to compact (session too small)" };
  }
  let requestTokenLimit: number | undefined;
  if (requestBudget && retention) {
    const emptyRequestTokens = estimateCompactedRequestTokens(
      projectReplacement(preparation, ""),
      requestBudget,
    );
    requestTokenLimit = retention.replacementLimit(emptyRequestTokens);
    const remaining = requestTokenLimit - emptyRequestTokens;
    preparation.summaryTokenBudget = Math.floor(remaining / SAFETY_MARGIN) - 1;
  }
  return {
    status: "prepared",
    requestBudget,
    pendingEntryIndex,
    pendingEntryId: pathEntries[pendingEntryIndex]?.id,
    requestTokenLimit,
    preparation,
    contextMessages,
    projectReplacement,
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
