import { randomUUID } from "node:crypto";
import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import {
  isPromptCachePrewarmRefusal,
  resolvePromptCachePrewarmRefusal,
} from "@openclaw/ai/transports";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { raceWithTimeout } from "@openclaw/retry";
import type { CompactionSettings } from "../../packages/agent-core/src/harness/compaction/compaction.js";
import { compactionSummaryMaxTokens } from "../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import { filterHeartbeatTranscriptArtifacts } from "../auto-reply/heartbeat-filter.js";
import { savesMemoryNotes } from "../auto-reply/reply/memory-flush-plan.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveCurrentSessionPrimaryConversation } from "../config/sessions/conversation-registry.js";
import { observeSessionTranscriptDatabase } from "../config/sessions/prepared-session-store.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { isExplicitChatFork } from "../config/sessions/session-entry-lineage.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readPromptCacheRecoveryKeysInWorker } from "../config/sessions/session-prompt-cache-recovery.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "../config/sessions/targets-runtime.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import {
  captureSessionTranscriptTargetBinding,
  type SessionTranscriptTargetBinding,
  sessionModelContextMemoryOwner,
} from "../config/sessions/transcript-target-binding.js";
import { resolveFreshSessionTotalTokens, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { boundContextEngineAssembly } from "../context-engine/bounded-context.js";
import { resolveEffectiveContextEngineId } from "../context-engine/registry-selection.js";
import { resolveMaxActiveTranscriptBytes } from "../context-engine/transcript-byte-limit.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import type { AssistantHistoryMessage, HistoryUsage } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getMemoryProviderRuntime } from "../plugins/memory-state.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import { defaultSlotIdForKey } from "../plugins/slots.js";
import {
  isGatewayRestartDraining,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  isCompletionReportInputProvenance,
  isHostGeneratedInputProvenance,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";
import { isPromptCacheKeepWarmSessionKey } from "../sessions/prompt-cache-recovery.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { isSteeredTurnInput } from "../sessions/user-turn-transcript.metadata.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { buildCoreCompactionInstructions } from "./agent-hooks/compaction-instructions.js";
import { createPreparedEmbeddedAgentSettingsManager } from "./agent-project-settings.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "./agent-scope-config.js";
import { resolveContextWindowInfo } from "./context-window-guard.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
import { shouldMergeConsecutiveTurns } from "./embedded-agent-helpers/turns.js";
import { endsTurnWithFinalSend } from "./embedded-agent-message-tool-source-reply.js";
import {
  resolvePromptCacheLifetimeMs,
  resolveReplayCacheLifetimeMs,
} from "./embedded-agent-runner/cache-ttl.js";
import {
  compactionDeadlineAt,
  resolveCompactionTimeoutMs,
} from "./embedded-agent-runner/compaction-safety-timeout.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "./embedded-agent-runner/execution-phase.js";
import { resolveExtraParams } from "./embedded-agent-runner/extra-params.js";
import {
  getHistoryLimitFromSessionKey,
  limitHistoryTurns,
} from "./embedded-agent-runner/history.js";
import { resolvePromptCacheInputs } from "./embedded-agent-runner/prompt-cache-retention.js";
import { projectGenericReplayHistory } from "./embedded-agent-runner/replay-history.js";
import { resolveEmbeddedSessionContextLimits } from "./embedded-agent-runner/run/session-context-limits.js";
import { isLikelyContextOverflowError } from "./failover/context-overflow.js";
import { resolveFastModeState } from "./fast-mode.js";
import {
  nextRequestView,
  resolveHandoffMaxBytes,
  sendsWholeHistoryOnSwitch,
} from "./harness/context-handoff.js";
import { AgentHarnessModelRequestPolicyError } from "./harness/errors.js";
import {
  canStartKeptHistory,
  coversCompactionTrigger,
  IDLE_COMPACTION_MIN_PROMPT_TOKENS,
  isIdleSummaryDisabled,
  matchesIdleCompactionHistory,
  readsForeignIdleSummary,
  resolveCompactionTrigger,
  resolveEarlySummaryLead,
} from "./prompt-cache-idle-compaction.js";
import {
  persistIdleSummary,
  readOwedNotesSource,
  restoreHeldIdleSummary,
} from "./prompt-cache-idle-summary-store.js";
import {
  cancelSummaries,
  clearPromptCacheKeepWarmState,
  MAX_WARM_TTL_MS,
  MIN_WARM_TTL_MS,
  nextPromptCacheKeepWarmDueAtMs as nextDueAtMs,
  promptCacheKeepWarmCandidateKey as candidateKey,
  promptCacheKeepWarmState as state,
  resolvePromptCacheKeepWarmLeadMs,
  trackSummaryRequest,
  type PromptCacheKeepWarmCandidate as Candidate,
  type PromptCacheIdleCompaction,
  type BackgroundSummary,
  type ServedAccount,
  type ServedRoute,
  type SummaryCut,
} from "./prompt-cache-keep-warm-candidates.js";
import type { CompactionResult } from "./runtime/index.js";
import type { SessionForkRequester } from "./session-fork-requester.js";
import {
  prepareSessionFork,
  readSessionForkPin,
  readSessionForkTurn,
  readTrailingToolBatch,
  resolveSessionForkModel,
  runSessionFork,
} from "./session-fork-run.js";
import {
  createSessionMaintenanceFollowup,
  prepareSessionMaintenanceRequest,
  scheduleSessionMaintenance,
} from "./session-maintenance/run.js";
import { resolveSessionSpeedModelRef } from "./session-model-ref.js";
import {
  collectCheckpointMessages,
  runCheckpointCompaction,
  type CheckpointReply,
} from "./sessions/compaction/checkpoint.js";
import { prepareAgentCompactionWork } from "./sessions/compaction/preparation.js";
import { createCompactionRequestBudget } from "./sessions/compaction/request-budget.js";
import { estimateVariableRequestTokens } from "./sessions/context-token-pressure.js";
import { findUnseenImageMessages } from "./sessions/image-omission.js";
import { generateSessionEntryId } from "./sessions/session-manager-id.js";
import { SessionManager } from "./sessions/session-manager.js";
import { resolveAgentTimeoutMs } from "./timeout.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "./tools/sessions-yield-tool.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";
import type { NormalizedUsage } from "./usage.js";

const log = createSubsystemLogger("agents/prompt-cache-keep-warm");

const MIN_PROMPT_TOKENS = 50_000;
const MAX_SERIES_MS = 12 * 60 * 60_000;
const MAX_PINGS = 24;
const UNPRICED_PINGS = 3;
const PROVIDER_BACKOFF_MS = 15 * 60_000;
const RECOVERY_RETRY_MS = 10_000;
const EGRESS_MARGIN_MS = 10_000;
const PING_TIMEOUT_MS = 60_000;
const PREWARM_PROMPT = ".";
const IDLE_COMPACTION_PINGS = 2;
const MAX_EARLY_SUMMARIES = 4;
const KEEP_WARM_OWNER = "core:prompt-cache-keep-warm";
// Summaries take minutes and pings must be on time, so they never share a queue.
const EARLY_SUMMARY_OWNER = "core:early-compaction-summary";
const IDLE_SUMMARY_OWNER = "core:idle-compaction-summary";
const EARLY_SUMMARY_RECHECK_MS = 15_000;

const NOTED_SKIPS = new Set([
  "route changed",
  "fast mode auto",
  "model unavailable",
  "near context limit",
  "no known warmable lifetime",
  "prewarm unsupported on this route",
  "prewarm unsupported on the ultrafast tier",
  "not interactive",
  "custom context engine",
]);
const MAX_NOTED_SKIPS = 256;
const STOPPED_SUMMARY_SETTLE_MS = 5_000;

type Route = { provider: string; model: string };

type CompactingRequest = {
  route: Route;
  /** The profile that must pay for the summary. Only the chat's own profile has a warm cache. */
  authProfileId: string | undefined;
  /** Receives the usage of each reply to a summary request that this compaction started. */
  onUsage: (usage: HistoryUsage) => void;
  previous?: ServedRoute;
};

const sameRoute = (left: Route, right: Route) =>
  left.provider === right.provider && left.model === right.model;

type Series = {
  expectedSession: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  anchorEntryId: string;
  route: Route;
  ttlMs: number;
  maxPings: number;
  pings: number;
  interactionAt: number;
  promptTokens: number;
  compaction?: {
    settings: CompactionSettings;
    contextWindow: number;
    /** Room left for the summary instruction beside the settled history and the summary itself. */
    instructionTokens: number;
  };
  /** A person started the last turn, so an ordinary ping is eligible without the summary. */
  interactive: boolean;
  /** An operator copied this chat; a prewarm cannot rebuild its switch view. */
  copiedChat: boolean;
  /** The view this route's next request reads; undefined when it replays these messages whole. */
  nextView: (messages: readonly AgentMessage[]) => Promise<ReturnType<typeof nextRequestView>>;
  /** Whether the foreground history window keeps every one of these messages. */
  windowCovers: (messages: readonly AgentMessage[]) => Promise<boolean>;
};

const TRANSCRIPT_LIMITS = {
  maxBytes: 8_388_608,
  maxEvents: 20_000,
  toolResultOverflow: "omit",
} as const;

export function resolvePromptCacheKeepWarmMaxPings(
  cost: { input?: number; cacheRead?: number; cacheWrite?: number } | undefined,
  ttlMs: number,
): number {
  const input = cost?.input ?? 0;
  const read = cost?.cacheRead ?? 0;
  if (!(input > 0 && read > 0)) {
    return UNPRICED_PINGS;
  }
  const write = ttlMs >= MAX_WARM_TTL_MS ? 2 * input : Math.max(cost?.cacheWrite ?? 0, input);
  const pings = Math.floor((write - read) / (2 * read) + 1e-9);
  return Math.min(MAX_PINGS, Math.max(1, pings));
}

async function recoverCandidates(cfg: OpenClawConfig, now: number): Promise<void> {
  if (now >= state.recoverUntilMs) {
    return;
  }
  const errors: unknown[] = [];
  const unread = state.unreadStores;
  const targets = unread.size ? [...unread] : await resolveAllAgentSessionStoreTargetsAsync(cfg);
  for (const target of targets) {
    try {
      const since = state.recoverUntilMs - 2 * MAX_WARM_TTL_MS;
      const keys = await readPromptCacheRecoveryKeysInWorker(target, since);
      for (const sessionKey of keys) {
        const key = candidateKey(target.agentId, sessionKey);
        if (!state.candidates.has(key)) {
          state.candidates.set(key, {
            agentId: target.agentId,
            sessionKey,
            storePath: target.storePath,
            dueAtMs: now,
          });
        }
      }
      unread.delete(target);
    } catch (error) {
      errors.push(error);
      unread.add(target);
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.map(formatErrorMessage).join("; "));
  }
}

type Plan = { series: Series; touchAt: number; source: TranscriptEntryAnchor | undefined };

export function readStoredPromptCacheKeepWarm(
  entry: Pick<SessionEntry, "lastInteractionAt" | "promptCacheKeepWarm">,
  anchorEntryId: string,
  route: Route,
): { pings: number; pingedAt: number } {
  const stored = entry.promptCacheKeepWarm;
  if (!stored) {
    return { pings: 0, pingedAt: 0 };
  }
  return {
    pings: (entry.lastInteractionAt ?? 0) <= stored.lastPingAt ? stored.pings : 0,
    pingedAt:
      stored.anchorEntryId === anchorEntryId &&
      stored.provider === route.provider &&
      stored.model === route.model
        ? stored.lastPingAt
        : 0,
  };
}

function readCompactionSettings(
  cfg: OpenClawConfig,
  { agentId }: Pick<Candidate, "agentId">,
  sessionId: string,
  contextTokenBudget: number,
): CompactionSettings {
  return createPreparedEmbeddedAgentSettingsManager({
    agentId,
    sessionId,
    cwd: resolveAgentWorkspaceDir(cfg, agentId),
    agentDir: resolveAgentDir(cfg, agentId),
    cfg,
    contextTokenBudget,
  }).getCompactionSettings();
}

async function readPlan(
  cfg: OpenClawConfig,
  candidate: Candidate,
  entry: SessionEntry,
  held: PromptCacheIdleCompaction | undefined,
  signal: AbortSignal,
  /** Receives the answering route and whether the held summary still starts this history. */
  observed: { answering?: { provider: string; model: string }; heldCurrent?: boolean } = {},
  /** Window of the reply that just settled, when planning the summary ahead of the trigger. */
  settledWindow?: number,
  previous?: ServedRoute,
  betweenTools = false,
): Promise<Plan | string> {
  const registry = getPluginRegistryForContext();
  const customEngine =
    registry !== null &&
    resolveEffectiveContextEngineId(cfg, registry) !== defaultSlotIdForKey("contextEngine");
  if (entry.archivedAt !== undefined || entry.pendingFinalDelivery) {
    return "archived or delivering";
  }
  if (
    (entry.agentHarnessId !== undefined && entry.agentHarnessId !== "openclaw") ||
    (entry.agentRuntimeOverride !== undefined && entry.agentRuntimeOverride !== "openclaw")
  ) {
    return "non-embedded runtime";
  }
  const scope = {
    agentId: candidate.agentId,
    sessionId: entry.sessionId,
    sessionKey: candidate.sessionKey,
    storePath: candidate.storePath,
  };
  const manager = await SessionManager.openModelContextAsync(scope, {
    signal,
    limits: TRANSCRIPT_LIMITS,
  });
  const wholeBranch = manager.getBranch();
  const branch = previous
    ? wholeBranch.slice(
        0,
        wholeBranch.findLastIndex(
          (item) =>
            item.type === "message" &&
            (item.message.role === "assistant" || item.message.role === "toolResult"),
        ) + 1,
      )
    : wholeBranch;
  const ahead = settledWindow !== undefined || previous !== undefined;
  const model =
    previous ?? resolveSessionForkModel({ cfg, agentId: candidate.agentId, entry }).model;
  const idleEnabled =
    !isIdleSummaryDisabled(cfg) &&
    !customEngine &&
    (ahead || readOwedNotesSource(entry) === undefined);
  const lastMessageIndex = branch.findLastIndex((item) => item.type === "message");
  const last = branch[lastMessageIndex];
  if (held) {
    const heldScope =
      scope.storePath === held.source.storePath
        ? scope
        : await readActiveTranscriptEntryAnchorAsync(
            { ...scope, entryId: held.source.entryId },
            signal,
          );
    observed.heldCurrent = matchesIdleCompactionHistory(held, heldScope, manager, branch, true);
    if (
      idleEnabled &&
      last &&
      model?.provider === held.route.provider &&
      model.model === held.route.model &&
      held.result.tokensBefore >= IDLE_COMPACTION_MIN_PROMPT_TOKENS &&
      readStoredPromptCacheKeepWarm(entry, last.id, held.route).pings >= IDLE_COMPACTION_PINGS &&
      matchesIdleCompactionHistory(held, heldScope, manager, branch)
    ) {
      return "idle summary held";
    }
  }
  const settled = readSettledReply(branch, entry.status === "done", betweenTools);
  if (
    !last ||
    !settled ||
    branch
      .slice(settled.index + 1)
      .some(
        (item) =>
          item.type === "compaction" || item.type === "reset" || item.type === "model_change",
      )
  ) {
    return "no settled reply";
  }
  const { reply, handoff } = settled;
  const route = { provider: reply.provider, model: reply.model };
  observed.answering = route;
  const usage = reply.usage;
  const promptTokens = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  if (promptTokens < MIN_PROMPT_TOKENS) {
    return "small prompt";
  }
  if (customEngine) {
    return "custom context engine";
  }
  if (model?.provider !== route.provider || model.model !== route.model) {
    return "route changed";
  }
  const requestMode = previous
    ? previous.fastMode
    : resolveFastModeState({
        cfg,
        provider: route.provider,
        model: route.model,
        agentId: candidate.agentId,
        sessionEntry: entry,
        sessionModel: resolveSessionSpeedModelRef(cfg, entry, candidate.agentId),
      }).requestMode;
  if (requestMode === "auto") {
    return "fast mode auto";
  }
  const { resolveModelAsync } = await import("./embedded-agent-runner/model.js");
  const resolved = await resolveModelAsync(
    route.provider,
    route.model,
    resolveAgentDir(cfg, candidate.agentId),
    cfg,
    { agentId: candidate.agentId },
  );
  if (!resolved.model) {
    return "model unavailable";
  }
  const contextWindow =
    settledWindow ??
    resolveContextWindowInfo({
      cfg,
      provider: route.provider,
      modelId: route.model,
      modelContextTokens:
        typeof resolved.model.contextTokens === "number" ? resolved.model.contextTokens : undefined,
      modelContextWindow: resolved.model.contextWindow,
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    }).tokens;
  const maxPromptTokens = resolveCompactionThreshold({
    contextWindowTokens: contextWindow,
    reserveTokensFloor: 0,
  });
  if (!ahead && promptTokens >= maxPromptTokens) {
    return "near context limit";
  }
  const settings = readCompactionSettings(cfg, candidate, entry.sessionId, contextWindow);
  const extraParams = resolveExtraParams({
    cfg,
    provider: route.provider,
    modelId: route.model,
    agentId: candidate.agentId,
  });
  const { retention, promptCacheTtl } = resolvePromptCacheInputs(extraParams);
  const refusal = resolvePromptCachePrewarmRefusal(resolved.model, {
    ...(ahead ? {} : { ...extraParams, fastMode: requestMode }),
    cacheRetention: retention,
  });
  if (refusal) {
    return refusal;
  }
  const ttlMs = resolvePromptCacheLifetimeMs({
    model: resolved.model,
    route,
    readBranch: () => branch,
    retention,
    promptCacheTtl,
  });
  if (ttlMs === undefined || ttlMs < MIN_WARM_TTL_MS || ttlMs > MAX_WARM_TTL_MS) {
    return "no known warmable lifetime";
  }
  const anchorAt = reply.timestamp;
  const turnInput = branch[findTurnInputIndex(branch, settled.index)];
  const inputAt = turnInput?.type === "message" ? turnInput.message.timestamp : undefined;
  let turnStartedAt = typeof inputAt === "number" ? inputAt : anchorAt;
  let interactionAt = entry.lastInteractionAt;
  if (handoff && !ahead) {
    const origin = await readHandoffOrigin(branch, settled.index, candidate);
    if (!origin) {
      return "not interactive";
    }
    turnStartedAt = origin.inputAt;
    interactionAt = origin.continued ? origin.inputAt : interactionAt;
  }
  const interactive = (entry.lastInteractionAt ?? 0) >= turnStartedAt - 60_000;
  // A copied chat fork's turns replay its own working-context projection, which a prewarm
  // cannot rebuild, so a ping would write a different prefix.
  const copiedChat =
    entry.forkSource !== undefined &&
    entry.forkSource.entryId === undefined &&
    isExplicitChatFork(candidate.sessionKey, entry.createdVia, entry.spawnDepth);
  // A handoff's next turn is its children's results, which an idle summary must not compact.
  const summaryCandidate =
    idleEnabled && (ahead || (!handoff && promptTokens >= IDLE_COMPACTION_MIN_PROMPT_TOKENS));
  // The plan reads a bounded suffix. Where a switch view it missed would make every ping
  // ineligible (a copied chat's, or an automation session's on its way to a summary), the
  // whole history is checked before the first ping.
  const replayModel = resolved.model;
  const replayPolicy = resolveTranscriptPolicy({
    modelApi: replayModel.api,
    provider: route.provider,
    modelId: route.model,
    model: replayModel,
    config: cfg,
    workspaceDir: resolveAgentWorkspaceDir(cfg, candidate.agentId),
  });
  // The foreground request reads this window of the history: rows its replay sanitizer projects
  // for this route (background results as user turns, silent and failed replies dropped,
  // thinking the route's policy removes), heartbeat rows filtered and the conversation's
  // history-turn limit applied.
  const replayed = async (messages: readonly AgentMessage[]) =>
    filterHeartbeatTranscriptArtifacts(
      (
        await projectGenericReplayHistory({
          messages: [...messages],
          provider: route.provider,
          modelApi: replayModel.api,
          model: replayModel,
          policy: replayPolicy,
          config: cfg,
        })
      ).messages,
    );
  const historyLimit = getHistoryLimitFromSessionKey(candidate.sessionKey, cfg, {
    accountId: deliveryContextFromSession(entry)?.accountId,
    peerId: (await resolveCurrentSessionPrimaryConversation(scope))?.routeContext?.peerId,
    chatType: entry.chatType,
  });
  const groupConsecutiveUserTurns =
    shouldMergeConsecutiveTurns(replayModel.api) && replayPolicy.validateAnthropicTurns;
  const maxActiveTranscriptBytes = resolveMaxActiveTranscriptBytes(cfg);
  // One projection per source serves both the switch-view and the window-coverage decisions.
  const projections = new WeakMap<
    readonly AgentMessage[],
    Promise<{ filtered: AgentMessage[]; windowed: AgentMessage[] }>
  >();
  const project = (messages: readonly AgentMessage[]) => {
    let projection = projections.get(messages);
    if (!projection) {
      projection = replayed(messages).then((filtered) => ({
        filtered,
        windowed: limitHistoryTurns(filtered, historyLimit, { groupConsecutiveUserTurns }),
      }));
      projections.set(messages, projection);
    }
    return projection;
  };
  const nextView = async (messages: readonly AgentMessage[]) =>
    nextRequestView({
      messages: (await project(messages)).windowed,
      route: `${route.provider}/${route.model}`,
      maxBytes: (bytesPerToken) =>
        resolveHandoffMaxBytes({
          contextTokens: contextWindow,
          config: cfg,
          maxActiveTranscriptBytes,
          bytesPerToken,
        }),
      recorded: messages,
      wholeOnSwitch: settings.enabled && sendsWholeHistoryOnSwitch(cfg),
      now: Date.now(),
      cacheLifetimeMs: (history) =>
        resolveReplayCacheLifetimeMs({
          model: replayModel,
          route,
          history,
          retention,
          promptCacheTtl,
        }),
    });
  const contextMessages = manager.buildSessionContext().messages;
  let sourceMessages: readonly AgentMessage[] | undefined;
  let view = await nextView(contextMessages);
  if (!view && (copiedChat || (!interactive && summaryCandidate))) {
    sourceMessages = (
      await SessionManager.openModelContextAsync(scope, { signal, forkRead: "history" })
    ).buildSessionContext().messages;
    view = await nextView(sourceMessages);
  }
  if (copiedChat && view) {
    return "copied chat fork with a switch view";
  }
  // With `compaction.idle` on, large sessions of every kind keep-warm admits end with an idle
  // summary, unless compaction is off or a selected context engine may own it.
  // Inside this route's own idle return view the summary request reads the view the pings
  // warmed, and its compaction ends the view: the rows the view left out stay behind the
  // checkpoint's index, as they stayed behind the view's pointer. A view of another model's
  // history only pings, since that model's turns are not this route's to compact.
  // The summary request reads the foreground window and the transcript byte cut, but its cut
  // replaces all history before the kept tail, so either leaving out earlier messages only pings.
  const windowCovers = async (messages: readonly AgentMessage[]) => {
    const { filtered, windowed } = await project(messages);
    return (
      windowed.length === filtered.length &&
      boundContextEngineAssembly(
        { messages: windowed, estimatedTokens: 0 },
        maxActiveTranscriptBytes,
      ).messages.length === windowed.length
    );
  };
  let compaction: Series["compaction"];
  if (
    summaryCandidate &&
    view?.kind !== "switch" &&
    (await windowCovers(contextMessages)) &&
    (sourceMessages === undefined || (await windowCovers(sourceMessages)))
  ) {
    const summaryTokens = compactionSummaryMaxTokens(resolved.model, settings.reserveTokens);
    compaction = settings.enabled
      ? {
          settings,
          contextWindow,
          instructionTokens: contextWindow - promptTokens - (usage?.output ?? 0) - summaryTokens,
        }
      : undefined;
  }
  if (!compaction && !interactive) {
    return "not interactive";
  }
  const { pings, pingedAt } = readStoredPromptCacheKeepWarm(entry, last.id, route);
  const series: Series = {
    expectedSession: { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
    anchorEntryId: last.id,
    route,
    ttlMs,
    maxPings: resolvePromptCacheKeepWarmMaxPings(resolved.model.cost, ttlMs),
    pings,
    interactionAt: compaction
      ? Math.max(entry.lastInteractionAt ?? 0, anchorAt)
      : (interactionAt ?? anchorAt),
    promptTokens,
    ...(compaction ? { compaction } : {}),
    interactive,
    copiedChat,
    nextView,
    windowCovers,
  };
  const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: last.id }, signal);
  return { series, touchAt: Math.max(anchorAt, pingedAt), source };
}

function findTurnInputIndex(branch: ReturnType<SessionManager["getBranch"]>, end: number): number {
  return branch.findLastIndex(
    (item, index) =>
      index < end &&
      item.type === "message" &&
      item.message.role === "user" &&
      !isSteeredTurnInput(item.message),
  );
}

function readPersonInputAt(item: ReturnType<SessionManager["getBranch"]>[number] | undefined) {
  if (item?.type !== "message" || typeof item.message.timestamp !== "number") {
    return undefined;
  }
  const provenance = normalizeInputProvenance(Reflect.get(item.message, "provenance"));
  return isHostGeneratedInputProvenance(provenance) ? undefined : item.message.timestamp;
}

async function readHandoffOrigin(
  branch: ReturnType<SessionManager["getBranch"]>,
  end: number,
  candidate: Candidate,
): Promise<{ inputAt: number; continued: boolean } | undefined> {
  const { listAwaitedSubagentSpawningRunIds } =
    await import("./subagents/registry/subagent-registry-requester-yield.js");
  const runIds = listAwaitedSubagentSpawningRunIds({
    requesterSessionKey: candidate.sessionKey,
    requesterAgentId: candidate.agentId,
  });
  if (!runIds) {
    return undefined;
  }
  if (runIds.size === 0) {
    const { hasExecYieldWake } = await import("./bash-process-registry.js");
    if (!hasExecYieldWake({ agentId: candidate.agentId, sessionKey: candidate.sessionKey })) {
      return undefined;
    }
  }
  const inputIndex = findTurnInputIndex(branch, end);
  const input = branch[inputIndex];
  if (
    input?.type !== "message" ||
    !isCompletionReportInputProvenance(Reflect.get(input.message, "provenance"))
  ) {
    const inputAt = readPersonInputAt(input);
    return inputAt === undefined ? undefined : { inputAt, continued: false };
  }
  if (runIds.size !== 1) {
    return undefined;
  }
  const isRunRow = (item: (typeof branch)[number] | undefined) =>
    item?.type === "message" &&
    (item.message.role === "assistant" || item.message.role === "toolResult");
  const spawnedAt = branch.findIndex(
    (item, index) =>
      index < inputIndex &&
      isRunRow(item) &&
      item.type === "message" &&
      runIds.has(readSessionTranscriptRunId(item.message) ?? ""),
  );
  const spawnInputIndex = spawnedAt < 0 ? -1 : findTurnInputIndex(branch, spawnedAt);
  const inputAt =
    spawnInputIndex < 0 || branch.slice(spawnInputIndex + 1, spawnedAt).some(isRunRow)
      ? undefined
      : readPersonInputAt(branch[spawnInputIndex]);
  return inputAt === undefined ? undefined : { inputAt, continued: true };
}

function readSettledReply(
  branch: ReturnType<SessionManager["getBranch"]>,
  runDone: boolean,
  betweenTools: boolean,
): { reply: AssistantHistoryMessage; index: number; handoff: boolean } | undefined {
  const batch = readTrailingToolBatch(branch);
  if (!batch) {
    return undefined;
  }
  const { assistant: reply, index } = batch;
  if (batch.results.length === 0 && !batch.withdrawnMail) {
    return reply.stopReason === "stop" ? { reply, index, handoff: false } : undefined;
  }
  if (reply.stopReason === "toolUse" && endsTurnWithFinalSend(reply, batch.results)) {
    return { reply, index, handoff: false };
  }
  const yielded = batch.results.some(
    (result) =>
      result.toolName === "sessions_yield" &&
      !result.isError &&
      (batch.yieldMarker ||
        (runDone &&
          isResumingAlreadyPendingSessionsYieldResult(result.toolName, {
            details: readToolResultPayload(result),
          }))),
  );
  return reply.stopReason === "toolUse" &&
    (yielded || betweenTools) &&
    batch.outstanding.length === 0
    ? { reply, index, handoff: yielded }
    : undefined;
}

function readToolResultPayload(message: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): unknown {
  const text = message.content.find((block) => block.type === "text")?.text;
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Output a capped ping may report (thinking models spend a few tokens before stopping). */
const MAX_PING_OUTPUT_TOKENS = 16;

function readWarmPrefix(usage: NormalizedUsage | undefined, promptTokens: number): boolean {
  const read = usage?.cacheRead ?? 0;
  return read > 0 && (usage?.cacheWrite ?? 0) <= read && read >= promptTokens / 2;
}

/** A route that ignores a ping's output cap would bill every ping as a full answer. */
function exceedsPingOutput(usage: NormalizedUsage | undefined): boolean {
  return (usage?.output ?? 0) > MAX_PING_OUTPUT_TOKENS;
}

type SlotOutcome =
  | {
      ok: false;
      error: unknown;
      cancelled: boolean;
      /** The provider was contacted, so its other requests pause after the failure. */
      sent?: boolean;
      /** The model stopped sending output, or kept writing past the ceiling. */
      stalled?: true;
      /**
       * The full source refused the summary: the session's requests use a view of another
       * model's history, or the history window leaves out messages its cut would replace.
       */
      refusedOnSource?: true;
    }
  | {
      ok: true;
      usage: NormalizedUsage | undefined;
      summary?: {
        result: CompactionResult;
        endedAt: number;
        expiresAt: number;
        personalProfile?: string;
      };
    };

function guardWarmRequest(
  provider: string,
  expiresAt: number,
  kind: "keep-warm" | "idle summary",
  onRequest?: () => void,
) {
  let started = false;
  let expired = false;
  return {
    onExecutionPhase: ({ phase, firstModelCallStarted }: EmbeddedAgentExecutionPhaseInfo) => {
      if (phase === "model_call_started" || firstModelCallStarted === true) {
        started = true;
        onRequest?.();
      }
    },
    assertCallerCurrent: () => {
      // A summary already generating at expiry can still be used.
      if (kind === "idle summary" && started) {
        return;
      }
      if (kind === "idle summary" && isIdleSummaryDisabled(getRuntimeConfig())) {
        expired = true;
        throw new Error("Background summaries were turned off before sending.");
      }
      if (!started && (state.providerBackoffUntil.get(provider) ?? 0) > Date.now()) {
        expired = true;
        throw new Error(`The provider was paused before the ${kind} was sent.`);
      }
      if (Date.now() > expiresAt - EGRESS_MARGIN_MS) {
        expired = true;
        throw new Error(`Prompt cache ${kind} reached the cache expiry before sending.`);
      }
    },
    failure(outcome: Extract<SlotOutcome, { ok: false }>) {
      const sent = started && !(outcome.error instanceof AgentHarnessModelRequestPolicyError);
      return { ...outcome, cancelled: outcome.cancelled || expired, sent };
    },
  };
}

/** Prepares the tool-free request that a ping or a summary sends on the settled turn's route. */
async function prepareWarmFork(
  cfg: OpenClawConfig,
  { agentId }: Candidate,
  entry: SessionEntry,
  source: NonNullable<Plan["source"]>,
  route: Series["route"],
  signal: AbortSignal,
  previous?: ServedRoute,
) {
  const turn = await readSessionForkTurn(source, signal);
  const model =
    previous ?? resolveSessionForkModel({ cfg, agentId, entry, turnModel: turn?.model }).model;
  if (model?.provider !== route.provider || model.model !== route.model) {
    return undefined;
  }
  const requester = { ...turn?.requester, senderIsOwner: false };
  const prepared = await prepareSessionFork({
    config: cfg,
    source,
    tools: [],
    model,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    requester,
  });
  return prepared && { model, requester, workspaceDir: prepared.workspaceDir };
}

async function readSummarySource(
  source: NonNullable<Plan["source"]>,
  compaction: NonNullable<Series["compaction"]>,
  series: Pick<Series, "nextView" | "windowCovers">,
  signal: AbortSignal,
  nearHistoryGuard = false,
) {
  const manager = await SessionManager.openModelContextAsync(source, {
    through: source,
    signal,
    forkRead: "history",
  });
  const limits = resolveEmbeddedSessionContextLimits({
    contextTokenBudget: compaction.contextWindow,
  });
  if (!nearHistoryGuard && manager.getHistoryGuardPressure(limits).shouldCompact) {
    const error = "history guard requires compaction";
    return { manager, refusal: { ok: false as const, error, cancelled: true } };
  }
  // The plan reads a bounded suffix; another model's reply before it still makes this route's
  // requests a switch view, whose turns are not this route's to compact, and older turns before
  // it can fall outside the window the summary request reads.
  const sourceMessages = manager.buildSessionContext().messages;
  const view = await series.nextView(sourceMessages);
  if (view?.kind === "switch" || !(await series.windowCovers(sourceMessages))) {
    const error = "the history uses a switch view or its window leaves out messages";
    const refusal = { ok: false as const, error, cancelled: true, refusedOnSource: true as const };
    return { manager, refusal };
  }
  return { manager, view, limits };
}

async function summarizeIdleSession(params: {
  cfg: OpenClawConfig;
  source: NonNullable<Plan["source"]>;
  /** The session's transcript binding, under which the summary request rebuilds its view. */
  target: SessionTranscriptTargetBinding;
  model: { provider: string; model: string; authProfileId?: string };
  onlyAccount?: ServedAccount;
  fastMode?: ServedRoute["fastMode"];
  requester: SessionForkRequester;
  workspaceDir: string;
  compaction: NonNullable<Series["compaction"]>;
  expiresAt: number;
  series: Pick<Series, "promptTokens" | "ttlMs" | "nextView" | "windowCovers">;
  signal: AbortSignal;
  owner?: string;
  nearHistoryGuard?: boolean;
  /** Runs when an attempt is queued, and again with its history size once its model call starts. */
  onAttempt?: (cut?: SummaryCut) => void;
  onProgress?: () => void;
  onUsage?: (usage: HistoryUsage) => void;
}): Promise<SlotOutcome> {
  const { cfg, source, model, compaction, signal } = params;
  const { nearHistoryGuard } = params;
  const read = await readSummarySource(source, compaction, params.series, signal, nearHistoryGuard);
  if (read.refusal) {
    return read.refusal;
  }
  const { manager, view, limits } = read;
  const pin = await readSessionForkPin(manager, source, model, signal);
  const pathEntries = manager.getBranch();
  const entryByMessage = new Map<AgentMessage, { id: string }>();
  const work = pin
    ? prepareAgentCompactionWork(
        pathEntries,
        {
          itemId: generateSessionEntryId(),
          settings: compaction.settings,
          mode: "auto",
          requestBudget: createCompactionRequestBudget({
            contextWindow: compaction.contextWindow,
            reserveTokens: compaction.settings.reserveTokens,
            systemPrompt: pin.prefix,
            tools: pin.tools,
          }),
        },
        (entry, message) => entryByMessage.set(message, entry),
      )
    : undefined;
  if (!pin || work?.status !== "prepared") {
    return { ok: false, error: "nothing to summarize", cancelled: true };
  }
  const { preparation } = work;
  if (nearHistoryGuard && !manager.fitsHistoryGuardFrom(preparation.firstKeptEntryId, limits)) {
    return { ok: false, error: "recent history is too large to keep", cancelled: true };
  }
  // Inside its own idle view the summary request reads only the view, which may hold an earlier
  // request without its outcome; quoted, that request would read as pending. The view holds the
  // idle run's turns whole, so the checkpoint quotes only requests from the run's start on. Earlier
  // ones stay in the transcript behind the history pointer.
  const quotedSince = view?.kind === "idle" ? (view.since ?? Number.POSITIVE_INFINITY) : undefined;
  let usage: NormalizedUsage | undefined;
  let failure: SlotOutcome | undefined;
  let endedAt: number | undefined;
  let expiresAt = params.expiresAt;
  const stallMs = resolveCompactionTimeoutMs(cfg);
  let deadlineAt: number | undefined;
  const result = await runCheckpointCompaction({
    preparation,
    source: {
      messages: collectCheckpointMessages(pathEntries, preparation, (message) =>
        quotedSince === undefined || Number(Reflect.get(message, "timestamp")) >= quotedSince
          ? entryByMessage.get(message)
          : undefined,
      ),
      previousSummary: preparation.previousSummary,
      historyDropped:
        manager.startsAfterOmittedHistory() &&
        !pathEntries.some((entry) => entry.type === "compaction"),
      unseenImageMessages: findUnseenImageMessages(pathEntries, preparation.firstKeptEntryId),
    },
    // Pinned schemas preserve the cache prefix. Only the turn that uses this
    // checkpoint knows which tools are callable, including deferred tools.
    toolNames: new Set(),
    additionalInstructions: buildCoreCompactionInstructions(
      undefined,
      preparation.latestUnresolvedUserRequest,
    ),
    lastingFacts: savesMemoryNotes({
      cfg,
      contextWindowTokens: compaction.contextWindow,
      sessionKey: source.sessionKey,
      writable: true,
    }),
    warm: async (instruction, requestSignal): Promise<CheckpointReply> => {
      if (estimateVariableRequestTokens([], instruction) > compaction.instructionTokens) {
        const error = "the history, instruction and summary exceed the context window";
        failure = { ok: false, error, cancelled: true };
        throw new Error(error);
      }
      let sentAt = Date.now();
      params.onAttempt?.();
      const stall = new AbortController();
      let stallTimer: NodeJS.Timeout | undefined;
      const noteProgress = () => {
        params.onProgress?.();
        deadlineAt ??= compactionDeadlineAt(stallMs);
        clearTimeout(stallTimer);
        stallTimer = setTimeout(
          () => stall.abort(new Error("The background summary timed out")),
          Math.max(0, Math.min(stallMs, deadlineAt - Date.now())),
        );
        stallTimer.unref();
      };
      const guard = guardWarmRequest(model.provider, expiresAt, "idle summary", () => {
        sentAt = Date.now();
        noteProgress();
        params.onAttempt?.(preparation);
      });
      const outcome = await runSessionFork(
        {
          config: cfg,
          source,
          prompt: instruction,
          tools: [],
          runId: `prompt-cache-keep-warm-${randomUUID()}`,
          owner: params.owner ?? IDLE_SUMMARY_OWNER,
          model,
          workspaceDir: params.workspaceDir,
          requester: params.requester,
          timeoutMs: compactionDeadlineAt(resolveCompactionTimeoutMs(cfg)) - Date.now(),
          cachedReply: true,
          onlyAccount: params.onlyAccount,
          fastMode: params.fastMode,
          sourceTarget: params.target,
          abortSignal: AbortSignal.any([requestSignal, stall.signal]),
          assertCallerCurrent: guard.assertCallerCurrent,
          onExecutionPhase: guard.onExecutionPhase,
          onModelProgress: noteProgress,
          onReplyUsage: params.onUsage,
        },
        async (settled) => settled,
      ).finally(() => clearTimeout(stallTimer));
      if (!outcome.ok) {
        failure ??=
          stall.signal.aborted && !requestSignal.aborted
            ? { ok: false, error: stall.signal.reason, cancelled: false, sent: true, stalled: true }
            : guard.failure(outcome);
        throw outcome.error;
      }
      endedAt = Date.now();
      usage = outcome.result.meta.agentMeta?.lastCallUsage ?? outcome.result.meta.agentMeta?.usage;
      if (readWarmPrefix(usage, params.series.promptTokens)) {
        expiresAt = sentAt + params.series.ttlMs;
      }
      const { meta } = outcome.result;
      const text = meta.finalAssistantMessageRawText ?? "";
      return {
        content: text ? [{ type: "text", text }] : [],
        stopReason: meta.stopReason === "stop" ? "stop" : "error",
        errorMessage: meta.stopReason,
      };
    },
    signal,
  }).catch((error: unknown) => {
    if (!failure && !signal.aborted) {
      log.warn(`Prompt cache idle summary failed: ${formatErrorMessage(error)}`);
    }
    return undefined;
  });
  if (failure) {
    return failure;
  }
  if (endedAt === undefined) {
    return { ok: false, error: "no summary request was sent", cancelled: true };
  }
  const cut = pathEntries.findIndex((entry) => entry.id === result?.firstKeptEntryId);
  const firstKept = cut < 0 ? undefined : pathEntries.slice(cut).find(canStartKeptHistory);
  return {
    ok: true,
    usage,
    ...(result
      ? {
          summary: {
            result: firstKept ? { ...result, firstKeptEntryId: firstKept.id } : result,
            endedAt,
            expiresAt,
            ...(pin.personalProfile ? { personalProfile: pin.personalProfile } : {}),
          },
        }
      : {}),
  };
}

async function scheduleIdleMemoryFlush(
  cfg: OpenClawConfig,
  candidate: Candidate,
  entry: SessionEntry,
  turn: {
    model: { provider: string; model: string; authProfileId?: string };
    requester: SessionForkRequester;
    personalProfile?: string;
    contextWindow: number;
  },
): Promise<void> {
  const { agentId, sessionKey } = candidate;
  const storePath = resolveSessionStorePathForScope({ agentId, sessionKey }, cfg);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const timeoutMs = resolveAgentTimeoutMs({ cfg });
  const request = await prepareSessionMaintenanceRequest({
    prepared: { cfg, sessionKey, storePath, timeoutMs },
    followupRun: createSessionMaintenanceFollowup({
      run: {
        agentId,
        agentDir: resolveAgentDir(cfg, agentId),
        workspaceDir,
        messageProvider: turn.requester.messageProvider,
        agentAccountId: turn.requester.agentAccountId,
        chatType: entry.chatType,
        groupId: turn.requester.groupId ?? undefined,
        groupChannel: turn.requester.groupChannel ?? undefined,
        groupSpace: turn.requester.groupSpace ?? undefined,
        sessionUserProfileId: turn.personalProfile,
        thinkLevel: normalizeThinkLevel(entry.thinkingLevel),
        thinkingCatalog: [
          {
            provider: turn.model.provider,
            id: turn.model.model,
            contextWindow: turn.contextWindow,
          },
        ],
        timeoutMs,
      },
      sessionEntry: entry,
      cfg,
      sessionKey,
      provider: turn.model.provider,
      model: turn.model.model,
      auth: {
        authProfileId: turn.model.authProfileId,
        authProfileIdSource: turn.model.authProfileId ? "user" : undefined,
      },
    }),
    sessionId: entry.sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    lifecycleGeneration: getAgentRunLifecycleGeneration(),
    startedAt: Date.now(),
    compactionPending: true,
  });
  if (request) {
    runOutsideAsyncWorkScope(() => scheduleSessionMaintenance(request));
  }
}

async function readCandidateSession(candidate: Candidate, signal: AbortSignal) {
  const scope = captureSessionTranscriptTargetBinding({
    agentId: candidate.agentId,
    sessionKey: candidate.sessionKey,
    storePath: candidate.storePath,
  });
  const { entry, databasePath, memoryIncarnation } = await withSessionEntryReadOnlyInWorker(
    { ...scope, projection: "list" },
    () => signal.throwIfAborted(),
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      return {
        entry: read.value,
        databasePath:
          owner.kind === "file"
            ? (owner.selectedStore?.physicalPath ?? owner.scope?.storePath)
            : undefined,
        memoryIncarnation: owner.kind === "incognito" ? owner.source?.databaseIdentity : undefined,
      };
    },
  );
  if (!entry?.sessionId) {
    return undefined;
  }
  const key = candidateKey(candidate.agentId, candidate.sessionKey);
  const target = { ...scope, sessionId: entry.sessionId };
  if (databasePath) {
    observeSessionTranscriptDatabase(target, databasePath);
  } else if (memoryIncarnation) {
    Object.defineProperty(target, sessionModelContextMemoryOwner, { value: memoryIncarnation });
  }
  if (databasePath || memoryIncarnation) {
    state.held.retireRotated(key, target, databasePath);
  }
  return { key, entry, target };
}

function restoreCandidateSummary(
  cfg: OpenClawConfig,
  candidate: Candidate,
  session: NonNullable<Awaited<ReturnType<typeof readCandidateSession>>>,
) {
  return restoreHeldIdleSummary({
    ...session,
    row: {
      agentId: candidate.agentId,
      sessionKey: candidate.sessionKey,
      storePath: candidate.storePath,
    },
    config: cfg,
  });
}

async function processCandidate(
  cfg: OpenClawConfig,
  candidate: Candidate,
  signal: AbortSignal,
  onSummary: () => void,
): Promise<number | undefined> {
  const session = await readCandidateSession(candidate, signal);
  if (!session) {
    return undefined;
  }
  const { key, entry, target } = session;
  if (state.summaries.get(key)?.sent) {
    return Date.now() + EARLY_SUMMARY_RECHECK_MS;
  }
  const held = restoreCandidateSummary(cfg, candidate, session);
  if (held?.pendingAppend) {
    return undefined;
  }
  const observed: Parameters<typeof readPlan>[5] = {};
  const plan = await readPlan(cfg, candidate, entry, held, signal, observed);
  if (plan === "idle summary held" || state.held.get(key, target) !== held || held?.pendingAppend) {
    return undefined;
  }
  const { model: selected } = resolveSessionForkModel({
    cfg,
    agentId: candidate.agentId,
    entry,
  });
  // A summary is this route's own only while it is both selected and answering: a fallback
  // answers while the primary stays selected, and a new selection has not answered yet, and
  // each reads the other route's held summary as its view prefix.
  const isHeldRoute = (route: { provider: string; model: string } | undefined) =>
    held !== undefined &&
    route?.provider === held.route.provider &&
    route.model === held.route.model;
  const heldOwn = isHeldRoute(selected) && isHeldRoute(observed.answering ?? selected);
  // Turning idle summaries off retires one held for any route, not only this one.
  if (held && (isIdleSummaryDisabled(cfg) || (heldOwn && observed.heldCurrent === false))) {
    state.held.discard(key, held);
  }
  const { notedSkips } = state;
  const noted = `${key}\0${entry.sessionId}`;
  // Each noted skip logs once per session until its outcome changes.
  const noteSkip = (reason: string) => {
    if (notedSkips.get(noted) === reason) {
      return;
    }
    notedSkips.delete(noted);
    notedSkips.set(noted, reason);
    for (const oldest of notedSkips.keys()) {
      if (notedSkips.size <= MAX_NOTED_SKIPS) {
        break;
      }
      notedSkips.delete(oldest);
    }
    log.info("Prompt cache keep-warm skipped", {
      sessionKeyHash: redactIdentifier(candidate.sessionKey),
      reason,
    });
  };
  if (typeof plan === "string") {
    if (NOTED_SKIPS.has(plan)) {
      noteSkip(plan);
    } else {
      log.debug(`No keep-warm for ${candidate.sessionKey}: ${plan}`);
    }
    return undefined;
  }
  const { series, touchAt, source } = plan;
  const now = Date.now();
  const leadMs = resolvePromptCacheKeepWarmLeadMs(series.ttlMs);
  const dueAt = touchAt + series.ttlMs - leadMs;
  const expiresAt = touchAt + series.ttlMs;
  if (now < dueAt) {
    return dueAt;
  }
  // A summary still held for another model is the switched route's view prefix: this route
  // keeps pinging, and summarizes only once that summary is gone. When this route replays the
  // whole history, no view reads it: it retires and this route's own summary slot applies.
  let foreignHeld = Boolean(held && !heldOwn);
  if (
    held &&
    foreignHeld &&
    series.compaction &&
    !(await series.nextView(
      (
        await SessionManager.openModelContextAsync(target, { signal, forkRead: "history" })
      ).buildSessionContext().messages,
    ))
  ) {
    state.held.discard(key, held);
    foreignHeld = false;
  }
  // An automation session pings only on the way to its own summary.
  if (series.compaction && !series.interactive && foreignHeld) {
    return undefined;
  }
  let summarize =
    series.pings >= IDLE_COMPACTION_PINGS && !foreignHeld ? series.compaction : undefined;
  if (now > (summarize ? dueAt + leadMs / 2 : expiresAt - EGRESS_MARGIN_MS)) {
    log.debug(`Keep-warm lapsed for ${candidate.sessionKey}: the cache may already be cold`);
    return undefined;
  }
  if (series.pings >= series.maxPings || now - series.interactionAt > MAX_SERIES_MS) {
    return undefined;
  }
  if ((state.providerBackoffUntil.get(series.route.provider) ?? 0) > now) {
    return undefined;
  }
  if (!source) {
    return undefined;
  }
  const early = state.summaries.get(key);
  if (early?.sent) {
    return now + EARLY_SUMMARY_RECHECK_MS;
  }
  // Looks at the chat again instead of queueing, so a summary never starts from a stale plan.
  if (summarize && [...state.summaries.values()].some(({ idle }) => idle !== undefined)) {
    const planned = JSON.stringify([source.entryId, series.route]);
    const read =
      candidate.waitsWith !== planned &&
      series.interactive &&
      !series.copiedChat &&
      (await readSummarySource(source, summarize, series, signal));
    if (!read || !read.refusal || !("refusedOnSource" in read.refusal)) {
      candidate.waitsWith = planned;
      const lastLookAt = dueAt + leadMs / 2 - 2_000;
      return Math.max(now + 1_000, Math.min(now + EARLY_SUMMARY_RECHECK_MS, lastLookAt));
    }
    summarize = undefined;
  }
  // The cache would expire before a queued summary starts.
  early?.cancel();
  using preparation = summarize
    ? state.held.prepare(key, target, source.storePath, source)
    : undefined;
  using writing = summarize
    ? trackSummary(candidate, series.route, signal, source.entryId)
    : undefined;
  const fork = await prepareWarmFork(cfg, candidate, entry, source, series.route, signal);
  const heldNow = state.held.get(key, target);
  if (!fork || state.candidates.get(key) !== candidate || (heldNow && heldNow !== held)) {
    return undefined;
  }
  const { model, requester, workspaceDir } = fork;
  const startedAt = Date.now();
  const ping = (): Promise<SlotOutcome> => {
    const guard = guardWarmRequest(model.provider, expiresAt, "keep-warm");
    return runSessionFork(
      {
        config: cfg,
        source,
        prompt: PREWARM_PROMPT,
        tools: [],
        runId: `prompt-cache-keep-warm-${randomUUID()}`,
        owner: KEEP_WARM_OWNER,
        model,
        workspaceDir,
        requester,
        timeoutMs: PING_TIMEOUT_MS,
        cachePrewarm: true,
        sourceTarget: target,
        abortSignal: signal,
        assertCallerCurrent: guard.assertCallerCurrent,
        onExecutionPhase: guard.onExecutionPhase,
      },
      async (settled) =>
        settled.ok
          ? {
              ok: true as const,
              usage:
                settled.result.meta.agentMeta?.lastCallUsage ??
                settled.result.meta.agentMeta?.usage,
            }
          : guard.failure(settled),
    );
  };
  if (summarize) {
    onSummary();
  }
  const notesNeedOwner = entry.chatType === "direct" && Boolean(getMemoryProviderRuntime());
  let outcome: SlotOutcome = summarize
    ? await summarizeIdleSession({
        cfg,
        source,
        target,
        model,
        requester,
        workspaceDir,
        compaction: summarize,
        series,
        expiresAt,
        signal: writing?.signal ?? signal,
        onAttempt: (cut) => writing?.onAttempt(source.entryId, cut),
        onProgress: writing?.onProgress,
      })
    : await ping();
  if (
    summarize &&
    !outcome.ok &&
    outcome.refusedOnSource &&
    series.interactive &&
    !series.copiedChat
  ) {
    summarize = undefined;
    outcome = await ping();
  }
  if (!outcome.ok) {
    if (signal.aborted || isGatewayRestartDraining()) {
      return candidate.dueAtMs;
    }
    // Refused before sending (the request's own thinking or output settings): no provider was
    // contacted, so other sessions on the provider keep their prewarms.
    if (isPromptCachePrewarmRefusal(outcome.error)) {
      noteSkip("prewarm unsupported on this route");
      return undefined;
    }
    if (!outcome.cancelled) {
      pauseAfterFailure(outcome, session, series.route.provider);
      log.warn(
        `Prompt cache keep-warm failed for ${candidate.sessionKey}: ${formatErrorMessage(outcome.error)}`,
      );
    }
    return undefined;
  }
  candidate.dueAtMs = Infinity;
  notedSkips.delete(noted);
  const { usage } = outcome;
  const read = usage?.cacheRead ?? 0;
  const written = usage?.cacheWrite ?? 0;
  log.info(summarize ? "Prompt cache idle summary" : "Prompt cache keep-warm ping", {
    sessionKey: candidate.sessionKey,
    provider: series.route.provider,
    model: series.route.model,
    ping: series.pings + 1,
    maxPings: series.maxPings,
    cacheRead: read,
    cacheWrite: written,
    output: usage?.output ?? 0,
  });
  const current = state.candidates.get(key);
  if (
    preparation &&
    outcome.summary &&
    state.held.get(key, target) === heldNow &&
    current &&
    !writing?.signal.aborted &&
    !isIdleSummaryDisabled(getRuntimeConfig()) &&
    sameSessionTranscriptStorePath(current.storePath, candidate.storePath)
  ) {
    const { personalProfile, ...summary } = outcome.summary;
    const idle: PromptCacheIdleCompaction = {
      source,
      ...preparation.prefix,
      route: model,
      ...summary,
      notesDue: true,
      row: {
        agentId: candidate.agentId,
        sessionKey: candidate.sessionKey,
        storePath: current.storePath,
      },
    };
    if (current === candidate) {
      preparation.hold(idle);
      if (summarize) {
        await persistIdleSummary(idle);
      }
      if (summarize && !notesNeedOwner && state.held.get(key, target) === idle) {
        await scheduleIdleMemoryFlush(cfg, candidate, entry, {
          model,
          requester,
          personalProfile,
          contextWindow: summarize.contextWindow,
        });
      }
    } else {
      const manager = await SessionManager.openModelContextAsync(source, {
        signal,
        limits: TRANSCRIPT_LIMITS,
      });
      const latest = state.candidates.get(key);
      Object.assign(idle, preparation.prefix);
      if (
        !signal.aborted &&
        latest &&
        sameSessionTranscriptStorePath(latest.storePath, current.storePath) &&
        matchesIdleCompactionHistory(
          idle,
          source,
          manager,
          manager.getBranch(),
          Boolean(writing?.early || writing?.awaited),
        )
      ) {
        preparation.hold(idle);
      }
    }
  }
  // A summary answers by design; only a ping is held to the output cap.
  if (
    !readWarmPrefix(usage, series.promptTokens) ||
    (!summarize && exceedsPingOutput(usage)) ||
    current !== candidate ||
    (summarize && signal.aborted)
  ) {
    return undefined;
  }
  const pings = series.pings + 1;
  if (heldOwn && held && state.held.get(key, target) === held) {
    held.expiresAt = Math.max(held.expiresAt, startedAt + series.ttlMs);
    await persistIdleSummary(held);
  }
  await recordCacheTouch(candidate, series, startedAt, pings);
  return !summarize && pings < series.maxPings ? startedAt + series.ttlMs - leadMs : undefined;
}

async function recordCacheTouch(
  candidate: Candidate,
  series: Series,
  touchedAt: number,
  pings: number,
): Promise<void> {
  await applySessionEntryOperation(
    {
      agentId: candidate.agentId,
      sessionKey: candidate.sessionKey,
      storePath: candidate.storePath,
    },
    {
      kind: "fields",
      expected: series.expectedSession,
      patch: {
        promptCacheKeepWarm: {
          anchorEntryId: series.anchorEntryId,
          provider: series.route.provider,
          model: series.route.model,
          lastPingAt: touchedAt,
          pings,
        },
        promptCacheExpiresAt: touchedAt + series.ttlMs,
      },
    },
    {
      preserveActivity: true,
      skipMaintenance: true,
      result: "none",
      onCommittedSource: () =>
        emitSessionLifecycleEvent({
          agentId: candidate.agentId,
          sessionKey: candidate.sessionKey,
          reason: "metadata",
          scope: "session-entry",
        }),
    },
  );
}

/** A reset chat keeps its session key and gets a new lifecycle revision. */
const earlyPauseKey = (session: NonNullable<Awaited<ReturnType<typeof readCandidateSession>>>) =>
  `${session.key}\0${session.entry.lifecycleRevision ?? ""}`;

function pauseAfterFailure(
  outcome: Extract<SlotOutcome, { ok: false }>,
  session: Parameters<typeof earlyPauseKey>[0],
  provider: string,
) {
  const retryAt = Date.now() + PROVIDER_BACKOFF_MS;
  if (
    outcome.stalled ||
    (outcome.sent && isLikelyContextOverflowError(formatErrorMessage(outcome.error)))
  ) {
    state.earlyPausedUntil.set(earlyPauseKey(session), retryAt);
  } else if (outcome.sent) {
    state.providerBackoffUntil.set(provider, retryAt);
  }
}

/** Registers the one summary that may be written for a chat at a time. */
function trackSummary(
  candidate: Candidate,
  route: BackgroundSummary["route"],
  signal: AbortSignal,
  /** The last message that an idle summary covers. */
  idleThroughEntryId?: string,
) {
  const key = candidateKey(candidate.agentId, candidate.sessionKey);
  const idle = idleThroughEntryId ? Promise.withResolvers<void>() : undefined;
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const cancelled = new AbortController();
  const work = AbortSignal.any([signal, cancelled.signal]);
  let throughEntryId = idleThroughEntryId;
  const summary: BackgroundSummary & Disposable = {
    route,
    idle: idle?.promise,
    signal: work,
    onAttempt: (entryId, cut) => {
      throughEntryId = entryId;
      trackSummaryRequest(
        summary,
        cut && {
          throughEntryId: entryId,
          firstKeptEntryId: cut.firstKeptEntryId,
          tokensBefore: cut.tokensBefore,
        },
      );
    },
    onProgress: () => {
      summary.progressedAt = Date.now();
    },
    cancel: () => cancelled.abort(),
    cancelIfReplaced: () => {
      void readCandidateSession(candidate, work)
        .then(async (current) => {
          const manager =
            current &&
            (await SessionManager.openModelContextAsync(current.target, {
              signal: work,
              limits: TRANSCRIPT_LIMITS,
            }));
          const branch = manager?.getBranch() ?? [];
          const covered = branch.findIndex(({ id }) => id === throughEntryId);
          if (
            throughEntryId &&
            (covered < 0 ||
              branch
                .slice(covered + 1)
                .some(({ type }) => type === "reset" || type === "compaction"))
          ) {
            cancelled.abort();
          }
        })
        .catch(() => {});
    },
    done,
    end: (writer) => {
      delete summary[writer];
      if (summary.idle || summary.early) {
        return;
      }
      if (state.summaries.get(key) === summary) {
        state.summaries.delete(key);
      }
      resolve();
    },
    [Symbol.dispose]: () => {
      summary.end("idle");
      idle?.resolve();
    },
  };
  state.summaries.set(key, summary);
  return summary;
}

type RunningTurn = { promptTokens: number; contextWindow: number; onStarted: () => void };

async function writeEarlySummary(
  cfg: OpenClawConfig,
  candidate: Candidate,
  session: NonNullable<Awaited<ReturnType<typeof readCandidateSession>>>,
  signal: AbortSignal,
  tracked: BackgroundSummary,
  nearHistoryGuard: boolean,
  compacting?: CompactingRequest,
  turn?: RunningTurn,
): Promise<boolean> {
  const { key, entry, target } = session;
  const held = restoreCandidateSummary(cfg, candidate, session);
  if (held?.pendingAppend) {
    return false;
  }
  const observed: Parameters<typeof readPlan>[5] = {};
  const previous = compacting?.previous;
  const plan = await readPlan(
    cfg,
    candidate,
    entry,
    held,
    signal,
    observed,
    previous ? undefined : (turn?.contextWindow ?? entry.contextTokens),
    previous,
    turn !== undefined,
  );
  if (typeof plan === "string" || !plan.source || !plan.series.compaction) {
    log.info("Early compaction summary not started", {
      sessionKeyHash: redactIdentifier(candidate.sessionKey),
      reason: typeof plan === "string" ? plan : "this history cannot be summarized ahead",
    });
    return false;
  }
  const { series, source, touchAt } = plan;
  const { compaction } = series;
  const { contextWindow, settings } = compaction!;
  const trigger = resolveCompactionTrigger(contextWindow, settings.reserveTokens);
  const lead = resolveEarlySummaryLead(contextWindow);
  if ((state.providerBackoffUntil.get(series.route.provider) ?? 0) > Date.now()) {
    return false;
  }
  if (held) {
    const own =
      held.route.provider === series.route.provider && held.route.model === series.route.model;
    const { tokensBefore } = held.result;
    const covers =
      tokensBefore >= trigger - 2 * lead ||
      (nearHistoryGuard && coversCompactionTrigger(tokensBefore, series.promptTokens));
    if (own && observed.heldCurrent && covers) {
      return held.notesDue !== undefined;
    }
  }
  tracked.onAttempt(source.entryId);
  using preparation = state.held.prepare(key, target, source.storePath, source);
  const fork = await prepareWarmFork(cfg, candidate, entry, source, series.route, signal, previous);
  if (!fork) {
    return false;
  }
  const { model, requester, workspaceDir } = fork;
  const startedAt = Date.now();
  const outcome = await summarizeIdleSession({
    cfg,
    source,
    target,
    model,
    onlyAccount: previous,
    fastMode: previous?.fastMode,
    requester,
    workspaceDir,
    compaction: compaction!,
    series,
    expiresAt: touchAt + series.ttlMs,
    signal,
    owner: EARLY_SUMMARY_OWNER,
    nearHistoryGuard,
    onAttempt: (cut) => tracked.onAttempt(source.entryId, cut),
    onProgress: tracked.onProgress,
    onUsage: compacting?.onUsage,
  });
  if (!outcome.ok) {
    if (!outcome.cancelled) {
      pauseAfterFailure(outcome, session, series.route.provider);
      log.warn(
        `Early compaction summary failed for ${redactIdentifier(candidate.sessionKey)}: ${formatErrorMessage(outcome.error)}`,
      );
    }
    return false;
  }
  if (!outcome.summary) {
    state.earlyPausedUntil.set(earlyPauseKey(session), Date.now() + PROVIDER_BACKOFF_MS);
    return false;
  }
  const current = await readCandidateSession(candidate, signal);
  if (!current) {
    return false;
  }
  const manager = await SessionManager.openModelContextAsync(current.target, {
    signal,
    limits: TRANSCRIPT_LIMITS,
  });
  const branch = manager.getBranch();
  const { personalProfile: _personalProfile, ...summary } = outcome.summary;
  const idle: PromptCacheIdleCompaction = {
    source,
    ...preparation.prefix,
    route: model,
    ...summary,
    notesDue: true,
    row: {
      agentId: candidate.agentId,
      sessionKey: candidate.sessionKey,
      storePath: candidate.storePath,
    },
  };
  if (!matchesIdleCompactionHistory(idle, source, manager, branch, true)) {
    return false;
  }
  preparation.hold(idle);
  if (state.held.get(key, target) !== idle) {
    return false;
  }
  log.info("Early compaction summary ready", {
    sessionKeyHash: redactIdentifier(candidate.sessionKey),
    provider: series.route.provider,
    model: series.route.model,
    promptTokens: series.promptTokens,
    trigger,
    durationMs: Date.now() - startedAt,
    cacheRead: outcome.usage?.cacheRead ?? 0,
  });
  if (branch.findLast((item) => item.type === "message")?.id === series.anchorEntryId) {
    if (readWarmPrefix(outcome.usage, series.promptTokens)) {
      await recordCacheTouch(candidate, series, idle.expiresAt - series.ttlMs, series.pings);
    } else {
      const forgetAtMs = Date.now() + MAX_WARM_TTL_MS;
      state.candidates.set(key, { ...candidate, dueAtMs: Infinity, forgetAtMs });
    }
  }
  return true;
}

/**
 * Starts the summary in the background once a settled reply nears the compaction trigger, so the
 * request that reaches the trigger applies it instead of waiting for one. Resolves to
 * the compaction count that a ready summary belongs to.
 */
export async function startEarlySummary(
  candidate: Omit<Candidate, "dueAtMs">,
  signal: AbortSignal,
  /** The compaction that is about to run, which wants a summary at any fill level. */
  compacting?: CompactingRequest,
  turn?: RunningTurn,
): Promise<number | undefined> {
  const cfg = getRuntimeConfig();
  const key = candidateKey(candidate.agentId, candidate.sessionKey);
  if (isIdleSummaryDisabled(cfg)) {
    return undefined;
  }
  if (!turn && !isPromptCacheKeepWarmSessionKey(candidate.sessionKey)) {
    state.nearHistoryGuard.delete(key);
    return undefined;
  }
  for (const [paused, until] of state.earlyPausedUntil) {
    if (until <= Date.now()) {
      state.earlyPausedUntil.delete(paused);
    }
  }
  const session = await readCandidateSession({ ...candidate, dueAtMs: 0 }, signal);
  if (!session) {
    return undefined;
  }
  const unclaimed = turn || compacting ? undefined : state.summaries.get(key);
  if (unclaimed?.notesUnclaimed) {
    delete unclaimed.notesUnclaimed;
    await racePromiseWithAbortSignal(unclaimed.done, signal);
    return startEarlySummary(candidate, signal);
  }
  let nearHistoryGuard =
    !compacting && (turn ? state.nearHistoryGuard.has(key) : state.nearHistoryGuard.delete(key));
  if (!compacting?.previous) {
    const promptTokens = turn?.promptTokens ?? resolveFreshSessionTotalTokens(session.entry);
    const contextWindow = turn?.contextWindow ?? session.entry.contextTokens;
    if (!contextWindow || !promptTokens || promptTokens < MIN_PROMPT_TOKENS) {
      return undefined;
    }
    const { reserveTokens } = readCompactionSettings(
      cfg,
      candidate,
      session.entry.sessionId,
      contextWindow,
    );
    const nearTokenLimit =
      promptTokens >=
      resolveCompactionTrigger(contextWindow, reserveTokens) -
        resolveEarlySummaryLead(contextWindow);
    if (!compacting && !nearHistoryGuard && !nearTokenLimit) {
      return undefined;
    }
    nearHistoryGuard &&= !nearTokenLimit;
  }
  const compactionCount = session.entry.compactionCount ?? 0;
  const model =
    compacting?.previous ??
    resolveSessionForkModel({ cfg, agentId: candidate.agentId, entry: session.entry }).model;
  if (
    !model ||
    (compacting &&
      !compacting.previous &&
      (!sameRoute(model, compacting.route) || model.authProfileId !== compacting.authProfileId))
  ) {
    return undefined;
  }
  const running = state.summaries.get(key);
  if (
    running?.early ||
    [...state.summaries.values()].filter(({ early }) => early).length >= MAX_EARLY_SUMMARIES ||
    state.earlyPausedUntil.has(earlyPauseKey(session))
  ) {
    return undefined;
  }
  const source = { ...candidate, dueAtMs: 0 };
  const idle = running?.idle;
  const summary = running ?? trackSummary(source, model, signal);
  summary.early = true;
  if (turn) {
    summary.notesUnclaimed = true;
    turn.onStarted();
  }
  const work = AbortSignal.any([signal, summary.signal]);
  const ready = await runWithGatewayIndependentRootWorkAdmission(
    async () => {
      let latest: typeof session | undefined = session;
      if (idle) {
        await racePromiseWithAbortSignal(idle, work);
        trackSummaryRequest(summary);
        summary.route = model;
        latest = state.earlyPausedUntil.has(earlyPauseKey(session))
          ? undefined
          : await readCandidateSession(source, work);
      }
      return latest
        ? await writeEarlySummary(
            cfg,
            source,
            latest,
            work,
            summary,
            nearHistoryGuard,
            compacting,
            turn,
          )
        : false;
    },
    "early-compaction-summary",
    work,
  )
    .catch((error: unknown) => {
      if (!work.aborted) {
        log.warn(
          `Early compaction summary skipped for ${redactIdentifier(candidate.sessionKey)}: ${formatErrorMessage(error)}`,
        );
      }
      return false;
    })
    .finally(() => summary.end("early"));
  return ready && !isIdleSummaryDisabled(getRuntimeConfig()) ? compactionCount : undefined;
}

/**
 * A summary that a compaction of this chat can commit without sending its history again: one that
 * is held, one being written, or with `write` a new one read from the prompt cache.
 */
export async function takeCompactionSummary(params: {
  candidate: Omit<Candidate, "dueAtMs">;
  route: Route;
  write?: Omit<CompactingRequest, "route">;
  signal: AbortSignal;
  /** The caller gives up after this long without `onProgress`. */
  timeoutMs: number;
  onProgress: () => void;
}): Promise<PromptCacheIdleCompaction | undefined> {
  const { route, signal } = params;
  const cfg = getRuntimeConfig();
  const candidate = { ...params.candidate, dueAtMs: 0 };
  const key = candidateKey(candidate.agentId, candidate.sessionKey);
  if (isIdleSummaryDisabled(cfg)) {
    return undefined;
  }
  let promptTokens = 0;
  const readHeld = async () => {
    const session = await readCandidateSession(candidate, signal);
    promptTokens = resolveFreshSessionTotalTokens(session?.entry) ?? 0;
    const idle = session && restoreCandidateSummary(cfg, candidate, session);
    if (
      !idle ||
      idle.applicationAttempted ||
      !sameRoute(idle.route, route) ||
      !coversCompactionTrigger(idle.result.tokensBefore, promptTokens)
    ) {
      return undefined;
    }
    const manager = await SessionManager.openModelContextAsync(session.target, {
      signal,
      limits: TRANSCRIPT_LIMITS,
    });
    return (await readsForeignIdleSummary(idle, manager, signal, session.target))
      ? idle
      : undefined;
  };
  const held = await readHeld();
  if (held) {
    return held;
  }
  let summary = state.summaries.get(key);
  if (summary && !sameRoute(summary.route, route)) {
    summary.cancel();
    state.summaries.delete(key);
    summary = undefined;
  }
  // A new early summary joins an idle one; without `write` only the idle one can be used.
  const running =
    summary?.early ||
    (!params.write &&
      summary?.sent &&
      coversCompactionTrigger(summary.sent.tokensBefore, promptTokens))
      ? summary
      : undefined;
  if (!running && !params.write) {
    return undefined;
  }
  if (running) {
    running.awaited = true;
  }
  // The caller's own timeout keeps running, so the wait ends in time for an ordinary compaction:
  // at the first check when the summary is still queued behind another chat's, and after half the
  // timeout without progress from the provider.
  const stop = new AbortController();
  const waiting = AbortSignal.any([signal, stop.signal]);
  let progressedAt = 0;
  let quietSince = Date.now();
  const watch = setInterval(
    () => {
      const current = state.summaries.get(key);
      if (current && (current.progressedAt ?? 0) > progressedAt) {
        progressedAt = current.progressedAt!;
        quietSince = Date.now();
        params.onProgress();
      } else if ((current && !current.sent) || Date.now() - quietSince >= params.timeoutMs / 2) {
        current?.cancel();
        stop.abort();
      }
    },
    Math.min(EARLY_SUMMARY_RECHECK_MS, params.timeoutMs / 3),
  );
  const started = running
    ? undefined
    : startEarlySummary(params.candidate, waiting, params.write && { route, ...params.write });
  try {
    await racePromiseWithAbortSignal<unknown>(running?.done ?? started!, waiting);
  } catch (error) {
    if (signal.aborted || !stop.signal.aborted) {
      throw error;
    }
  } finally {
    clearInterval(watch);
    // A stopped request is still billed, and reports its usage as it settles.
    if (started) {
      await raceWithTimeout(
        started.catch(() => undefined),
        STOPPED_SUMMARY_SETTLE_MS,
        () => undefined,
      );
    }
  }
  return await readHeld();
}

export async function runPromptCacheKeepWarm(signal: AbortSignal): Promise<number> {
  const cfg = getRuntimeConfig();
  if (isIdleSummaryDisabled(cfg)) {
    cancelSummaries();
  }
  if (cfg.agents?.defaults?.promptCacheKeepWarm === false) {
    clearPromptCacheKeepWarmState();
    return Infinity;
  }
  if (isMemoryPressureHigh()) {
    return Date.now() + 60_000;
  }
  const first = state.recoverAtMs === 0;
  for (const [key, candidate] of state.candidates) {
    if (signal.aborted || isGatewayRestartDraining()) {
      return Date.now() + RECOVERY_RETRY_MS;
    }
    if (Date.now() >= (candidate.forgetAtMs ?? Infinity)) {
      state.candidates.delete(key);
      continue;
    }
    if (candidate.dueAtMs > Date.now()) {
      continue;
    }
    const recheck = () => {
      candidate.dueAtMs = Date.now() + EARLY_SUMMARY_RECHECK_MS;
    };
    if (state.summaries.get(key)?.idle) {
      recheck();
      continue;
    }
    const settle = (next?: number, retryAtMs = Infinity) => {
      if (state.candidates.get(key) !== candidate) {
        return;
      }
      candidate.forgetAtMs =
        next === undefined ? (candidate.forgetAtMs ?? Date.now() + MAX_WARM_TTL_MS) : undefined;
      candidate.dueAtMs = next ?? retryAtMs;
    };
    const { promise: summarizing, resolve } = Promise.withResolvers<void>();
    const work = runWithGatewayIndependentRootWorkAdmission(
      () =>
        processCandidate(cfg, candidate, signal, () => {
          recheck();
          resolve();
        }),
      "prompt-cache-keep-warm",
      signal,
    ).then(
      (next) => settle(next),
      (error: unknown) => {
        if (signal.aborted || isGatewayRestartDraining()) {
          return "stopped";
        }
        log.debug(
          `Prompt cache keep-warm skipped ${candidate.sessionKey}: ${formatErrorMessage(error)}`,
        );
        settle(
          undefined,
          candidate.dueAtMs === Infinity ? undefined : Date.now() + RECOVERY_RETRY_MS,
        );
        return undefined;
      },
    );
    // A summary goes on beside the other chats' pings.
    if ((await Promise.race([work, summarizing])) === "stopped") {
      return Date.now() + RECOVERY_RETRY_MS;
    }
  }
  if (state.recoverAtMs <= Date.now()) {
    if (state.recoverAtMs === 0) {
      state.recoverUntilMs = Date.now() + MAX_WARM_TTL_MS;
      state.unreadStores.clear();
    }
    state.recoverAtMs = await runWithGatewayIndependentRootWorkAdmission(
      () => recoverCandidates(cfg, Date.now()),
      "prompt-cache-keep-warm",
      signal,
    ).then(
      () => Infinity,
      (error: unknown) => {
        log[first ? "warn" : "debug"](`Keep-warm recovery failed: ${formatErrorMessage(error)}`);
        return Date.now() + RECOVERY_RETRY_MS;
      },
    );
    if (first) {
      return runPromptCacheKeepWarm(signal);
    }
  }
  return Math.min(nextDueAtMs(), state.recoverAtMs);
}
