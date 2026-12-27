import {
  asNonNegativeFiniteNumber,
  floorPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  setSessionRuntimeModel,
  type SessionEntry,
} from "../../config/sessions.js";
import {
  applySettledSessionGoalUsage,
  type SessionGoalBudgetAdmission,
} from "../../config/sessions/goals-transitions.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { reduceSessionBookkeeping } from "../../config/sessions/session-entry-patch-operation.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "../../config/sessions/session-entry-projection.js";
import { projectSessionUsageSnapshot } from "../../config/sessions/session-entry-usage.js";
import { projectSessionSnapshotChanges } from "../../config/sessions/session-snapshot-merge.js";
import {
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { resolveMaintenanceConfigFromInput } from "../../config/sessions/store-maintenance.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { SessionFastModeFields } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readVisibleSessionActivityAt } from "../../gateway/session-row-transcript-backfill.js";
import { resolveModelCostConfig } from "../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import { clearAllCliSessions } from "../cli-session.js";
import { resolveContextTokensForModel } from "../context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import type { CompactionAccountingFact } from "../embedded-agent-runner/run/internal-params.js";
import type { EmbeddedAgentCompactResult } from "../embedded-agent-runner/types.js";
import { fallbackKeepsStoredRefusal, recordFastModeDeclined } from "../fast-mode.js";
import { prepareSessionAccessProgramRepair } from "../session-access-program.js";
import { deriveSessionTotalTokens, hasNonzeroUsage } from "../usage.js";

type RunResult = Awaited<ReturnType<(typeof import("../embedded-agent.js"))["runEmbeddedAgent"]>>;

export async function updateSessionStoreAfterAgentRun(params: {
  agentId: string;
  cfg: OpenClawConfig;
  agentDir: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  sessionStore: Record<string, SessionEntry>;
  defaultProvider: string;
  defaultModel: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  result: RunResult;
  goalUsage?: {
    admitted: SessionGoalBudgetAdmission;
    tokens: number | undefined;
  };
  compactionAccounting?: Extract<CompactionAccountingFact, { kind: "durable" }>;
  touchInteraction?: boolean;
  preserveRuntimeModel?: boolean;
  preserveUserFacingSessionModelState?: boolean;
}) {
  const {
    cfg,
    sessionId,
    sessionKey,
    storePath,
    sessionStore,
    defaultProvider,
    defaultModel,
    fallbackProvider,
    fallbackModel,
    result,
  } = params;
  const now = Date.now();
  const touchInteraction = params.touchInteraction !== false;

  const usage = result.meta.agentMeta?.usage;
  const promptTokens = result.meta.agentMeta?.promptTokens;
  const lastCallUsage = result.meta.agentMeta?.lastCallUsage;
  const modelUsed = result.meta.agentMeta?.model ?? fallbackModel ?? defaultModel;
  const providerUsed = result.meta.agentMeta?.provider ?? fallbackProvider ?? defaultProvider;
  const agentHarnessId = normalizeOptionalString(result.meta.agentMeta?.agentHarnessId);
  const runtimeContextTokens = floorPositiveFiniteNumber(result.meta.agentMeta?.contextTokens);
  const contextBudgetStatus = result.meta.agentMeta?.contextBudgetStatus;
  const contextTokens =
    runtimeContextTokens !== undefined
      ? runtimeContextTokens
      : (resolveContextTokensForModel({
          cfg,
          provider: providerUsed,
          model: modelUsed,
          fallbackContextTokens: DEFAULT_CONTEXT_TOKENS,
          allowAsyncLoad: false,
        }) ?? DEFAULT_CONTEXT_TOKENS);
  const contextTokensSource = result.meta.agentMeta?.contextTokensSource ?? "resolved";

  const preserveUserFacingRunState = params.preserveUserFacingSessionModelState === true;
  const preserveRuntimeModel = params.preserveRuntimeModel === true || preserveUserFacingRunState;
  const hadPreExistingEntry = sessionStore[sessionKey] !== undefined;
  const entry: InternalSessionEntry = sessionStore[sessionKey] ?? {
    sessionId,
    updatedAt: now,
    sessionStartedAt: now,
  };
  const expectedSession = params.compactionAccounting?.target ?? entry;
  const currentContextSnapshot = params.compactionAccounting?.currentContextSnapshot;
  const updatesContext = !preserveUserFacingRunState || currentContextSnapshot !== undefined;
  if (updatesContext && expectedSession.sessionId !== sessionId) {
    return;
  }
  const visibleActivityAt = preserveUserFacingRunState
    ? undefined
    : await readVisibleSessionActivityAt({
        agentId: params.agentId,
        storePath,
        sessionKey,
        sessionId,
        sessionEntry: entry,
      });
  const touchActivity = (visibleActivityAt ?? 0) > (entry.lastActivityAt ?? 0);
  const next: InternalSessionEntry = {
    ...entry,
    updatedAt: now,
    sessionStartedAt: entry.sessionStartedAt ?? now,
    lastInteractionAt: touchInteraction ? now : entry.lastInteractionAt,
    lastActivityAt: touchActivity ? visibleActivityAt : entry.lastActivityAt,
    promptCacheExpiresAt: result.meta.agentMeta?.promptCacheExpiresAt,
    ...(preserveRuntimeModel
      ? {}
      : {
          contextTokens,
          contextTokensSource,
        }),
  };
  if (!preserveRuntimeModel) {
    setSessionRuntimeModel(next, {
      provider: providerUsed,
      model: modelUsed,
    });
  } else if (entry.model && entry.modelProvider) {
    setSessionRuntimeModel(next, { provider: entry.modelProvider, model: entry.model });
  }
  if (!preserveUserFacingRunState) {
    if (!preserveRuntimeModel) {
      next.agentHarnessId = agentHarnessId;
    }
    next.abortedLastRun = result.meta.aborted ?? false;
    if (result.meta.systemPromptReport) {
      next.systemPromptReport = result.meta.systemPromptReport;
    }
    if (!preserveRuntimeModel) {
      next.contextBudgetStatus = contextBudgetStatus;
    }
  }
  const observedRefusal = recordFastModeDeclined({
    agentMeta: result.meta.agentMeta,
    provider: providerUsed,
    model: modelUsed,
    session: sessionKey,
  });
  const fellBack =
    (fallbackProvider !== undefined && fallbackProvider !== defaultProvider) ||
    (fallbackModel !== undefined && fallbackModel !== defaultModel);
  const stored: SessionFastModeFields = entry;
  const fastModeDeclined =
    observedRefusal &&
    !fallbackKeepsStoredRefusal(stored._fastModeDeclined, observedRefusal, fellBack)
      ? observedRefusal
      : undefined;
  if (fastModeDeclined) {
    next._fastModeDeclined = fastModeDeclined;
  }
  const hasUsage = hasNonzeroUsage(usage);
  if (!preserveUserFacingRunState) {
    const runEstimatedCostUsd = asNonNegativeFiniteNumber(
      await estimateAggregateUsageCostAsync({
        usage,
        prepareCost: () =>
          resolveModelCostConfig({
            provider: providerUsed,
            model: modelUsed,
            config: cfg,
            agentDir: params.agentDir,
          }),
      }),
    );
    Object.assign(next, projectSessionUsageSnapshot(usage, runEstimatedCostUsd));
  }
  if (updatesContext) {
    const goalUsesContext = next.goal && next.agentHarnessId && next.agentHarnessId !== "openclaw";
    if (currentContextSnapshot || hasUsage || goalUsesContext) {
      const totalTokens = currentContextSnapshot
        ? currentContextSnapshot.tokens
        : deriveSessionTotalTokens({ lastCallUsage, contextTokens, promptTokens });
      next.totalTokens = totalTokens;
      next.totalTokensFresh = totalTokens !== undefined;
      next.totalTokensVersion =
        totalTokens !== undefined ? SESSION_TOTAL_TOKENS_VERSION : undefined;
    } else {
      next.totalTokensFresh = false;
      next.totalTokensVersion = undefined;
    }
  }
  const accessProgramRepair = !preserveRuntimeModel
    ? prepareSessionAccessProgramRepair({
        config: cfg,
        agentId: params.agentId,
        entry,
        meta: result.meta.agentMeta,
      })
    : undefined;
  const metadataPatch = preserveUserFacingRunState
    ? {
        updatedAt: next.updatedAt,
        ...(touchInteraction ? { lastInteractionAt: next.lastInteractionAt } : {}),
      }
    : next;
  const maintenanceConfig = resolveMaintenanceConfigFromInput(cfg.session?.maintenance);
  await patchSessionEntryCore(
    {
      agentId: params.agentId,
      storePath,
      sessionKey,
    },
    (currentEntry, context) => {
      if (
        (!context.existingEntry && hadPreExistingEntry) ||
        (updatesContext &&
          context.existingEntry &&
          !isSameSessionLifecycleOwner(context.existingEntry, expectedSession))
      ) {
        return null;
      }
      const patch: Partial<InternalSessionEntry> = preserveUserFacingRunState
        ? { ...metadataPatch }
        : projectSessionSnapshotChanges({ initial: entry, next, current: currentEntry });
      if (accessProgramRepair) {
        Object.assign(patch, reduceSessionBookkeeping(currentEntry, accessProgramRepair));
      }
      if (
        preserveUserFacingRunState &&
        fastModeDeclined &&
        context.existingEntry &&
        isSameSessionLifecycleOwner(context.existingEntry, entry)
      ) {
        patch._fastModeDeclined = fastModeDeclined;
      }
      if (updatesContext) {
        patch.totalTokens = next.totalTokens;
        patch.totalTokensFresh = next.totalTokensFresh;
        patch.totalTokensVersion = next.totalTokensVersion;
      }
      if (
        params.goalUsage &&
        context.existingEntry &&
        isSameSessionLifecycleOwner(currentEntry, expectedSession)
      ) {
        const goal = applySettledSessionGoalUsage(
          currentEntry.goal,
          params.goalUsage.admitted,
          params.goalUsage.tokens,
          now,
        );
        if (goal) {
          patch.goal = goal;
        }
      }
      if (touchActivity && !preserveUserFacingRunState && currentEntry.snoozedUntil !== undefined) {
        patch.snoozedUntil = undefined;
        patch.snoozedAt = undefined;
      }
      return patch;
    },
    {
      workerGuard: {},
      ...(preserveUserFacingRunState || params.compactionAccounting
        ? {}
        : { fallbackEntry: entry }),
      maintenanceConfig,
      onCommitted: (committed) => {
        sessionStore[sessionKey] = committed;
      },
    },
  );
}

type GoalWriter = Pick<
  InternalSessionEntry,
  "sessionId" | "lifecycleRevision" | "activeWriterRunId"
>;

export async function settleRejectedCommandGoal(params: {
  agentId: string;
  sessionKey: string;
  storePath: string;
  expected: GoalWriter;
  admitted: SessionGoalBudgetAdmission;
  tokens: number | undefined;
  assertCurrent: SessionSourceAssertion;
}) {
  await patchSessionEntryCore(
    { agentId: params.agentId, sessionKey: params.sessionKey, storePath: params.storePath },
    (entry, { existingEntry }) =>
      existingEntry && isSameSessionLifecycleOwner(entry, params.expected)
        ? reduceSessionBookkeeping(entry, {
            kind: "goal-usage",
            admitted: params.admitted,
            tokens: params.tokens,
            updatedAt: Date.now(),
          })
        : null,
    { ...sessionEntryCommitGuardOptions(params.assertCurrent), preserveActivity: true },
  );
}

function isSameSessionLifecycleOwner(
  current: InternalSessionEntry,
  expected: Pick<InternalSessionEntry, "sessionId" | "lifecycleRevision" | "activeWriterRunId">,
): boolean {
  return (
    current.sessionId === expected.sessionId &&
    current.lifecycleRevision === expected.lifecycleRevision &&
    current.activeWriterRunId === expected.activeWriterRunId
  );
}

export async function recordCliCompactionInStore(params: {
  agentId: string;
  compactionKind: NonNullable<EmbeddedAgentCompactResult["compactionKind"]>;
  sessionKey: string;
  sessionStore: Record<string, SessionEntry>;
  storePath: string;
  tokensAfter?: number;
  expectedSession: Pick<
    InternalSessionEntry,
    "sessionId" | "lifecycleRevision" | "activeWriterRunId"
  >;
}): Promise<SessionEntry | undefined> {
  const { compactionKind, sessionKey, sessionStore, storePath, expectedSession } = params;
  const entry = sessionStore[sessionKey];
  if (!entry) {
    return undefined;
  }

  const next = { ...entry };
  if (compactionKind === "context-engine") {
    clearAllCliSessions(next);
  }
  next.compactionCount = (entry.compactionCount ?? 0) + 1;
  next.updatedAt = Date.now();
  const tokensAfterCompaction = asNonNegativeFiniteNumber(params.tokensAfter);
  next.contextBudgetStatus = undefined;
  Object.assign(next, SESSION_RUN_USAGE_CLEAR_PATCH);
  if (tokensAfterCompaction !== undefined) {
    next.totalTokens = Math.floor(tokensAfterCompaction);
    next.totalTokensFresh = true;
    next.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
  } else {
    next.totalTokensFresh = false;
    next.totalTokensVersion = undefined;
  }

  let committedEntry: SessionEntry | undefined;
  await patchSessionEntryCore(
    {
      agentId: params.agentId,
      storePath,
      sessionKey,
    },
    (currentEntry, context) => {
      if (!context.existingEntry || !isSameSessionLifecycleOwner(currentEntry, expectedSession)) {
        return null;
      }
      return {
        ...currentEntry,
        ...projectSessionSnapshotChanges({ initial: entry, next, current: currentEntry }),
        compactionCount: (currentEntry.compactionCount ?? 0) + 1,
      };
    },
    {
      workerGuard: {},
      onCommitted: (committed) => {
        committedEntry = committed;
        sessionStore[sessionKey] = committed;
      },
    },
  );
  return committedEntry;
}
