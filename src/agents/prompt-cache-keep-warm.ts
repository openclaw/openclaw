import { randomUUID } from "node:crypto";
import { resolveOpenAIResponsesRequestServiceTier } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import type { CompactionSettings } from "../../packages/agent-core/src/harness/compaction/compaction.js";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import { filterHeartbeatTranscriptArtifacts } from "../auto-reply/heartbeat-filter.js";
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
  sessionModelContextMemoryOwner,
} from "../config/sessions/transcript-target-binding.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveMaxActiveTranscriptBytes } from "../context-engine/transcript-byte-limit.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import type { AssistantHistoryMessage } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { getMemoryProviderRuntime } from "../plugins/memory-state.js";
import { defaultSlotIdForKey } from "../plugins/slots.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import {
  isCompletionReportInputProvenance,
  isHostGeneratedInputProvenance,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";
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
import {
  resolvePromptCacheLifetimeMs,
  resolveReplayCacheLifetimeMs,
} from "./embedded-agent-runner/cache-ttl.js";
import { resolveCompactionTimeoutMs } from "./embedded-agent-runner/compaction-safety-timeout.js";
import { resolveExtraParams } from "./embedded-agent-runner/extra-params.js";
import {
  getHistoryLimitFromSessionKey,
  limitHistoryTurns,
} from "./embedded-agent-runner/history.js";
import { parseCacheRetention } from "./embedded-agent-runner/prompt-cache-retention.js";
import { resolveFastModeState } from "./fast-mode.js";
import { handoffMaxBytes, replaysWholeHistory } from "./harness/context-handoff.js";
import {
  isIdleSummaryDisabled,
  matchesIdleCompactionHistory,
} from "./prompt-cache-idle-compaction.js";
import {
  clearPromptCacheKeepWarmState,
  MAX_WARM_TTL_MS,
  nextPromptCacheKeepWarmDueAtMs as nextDueAtMs,
  promptCacheKeepWarmCandidateKey as candidateKey,
  promptCacheKeepWarmState as state,
  resolvePromptCacheKeepWarmLeadMs,
  type PromptCacheKeepWarmCandidate as Candidate,
  type PromptCacheIdleCompaction,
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
import { generateSessionEntryId } from "./sessions/session-manager-id.js";
import { SessionManager } from "./sessions/session-manager.js";
import { resolveAgentTimeoutMs } from "./timeout.js";
import { isResumingAlreadyPendingSessionsYieldResult } from "./tools/sessions-yield-tool.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";
import type { NormalizedUsage } from "./usage.js";

/**
 * Keep-warm for idle interactive sessions: shortly before the provider's known prompt-cache
 * lifetime ends, send one read-only prewarm of the session's own request (a tool-free session
 * fork with `cachePrewarm`), so the user's next turn reads the cache instead of rewriting it.
 *
 * Large sessions (any turn kind) end the series with an idle summary instead: after two pings,
 * the slot's request is the session's own request plus the compaction checkpoint instruction.
 * The result is held in memory; the next request boundary commits it only if the cache went
 * cold meanwhile, so a warm return keeps the full history and a cold one skips the rewrite.
 *
 * Every decision comes from stored facts read when a ping is due: the session row (its
 * `promptCacheKeepWarm` record of the last prewarm) and the transcript's last provider
 * response (its request time, route, prompt size and cache-write tier). Cron maintenance owns
 * the wake; this module keeps only due times, so a Gateway restart resumes a series where the
 * stored record left it.
 */

const log = createSubsystemLogger("agents/prompt-cache-keep-warm");

/** Smaller prompts gain too little per return to spend requests on. */
const MIN_PROMPT_TOKENS = 50_000;
/** Return probability keeps falling with idle time; stop an abandoned session's pings. */
const MAX_SERIES_MS = 12 * 60 * 60_000;
const MAX_PINGS = 24;
const UNPRICED_PINGS = 3;
/** A failed ping (often a rate limit) pauses the whole provider. */
const PROVIDER_BACKOFF_MS = 15 * 60_000;
/** The request must reach the provider this long before expiry. */
const EGRESS_MARGIN_MS = 10_000;
const PING_TIMEOUT_MS = 60_000;
/** The prewarm's trailing item; it is never cached or answered. */
const PREWARM_PROMPT = ".";
/** From this size a cold return costs enough that an idle summary pays for itself. */
const IDLE_COMPACTION_MIN_PROMPT_TOKENS = 150_000;
/** A return during the first pings keeps the full history; the summary takes the next slot. */
const IDLE_COMPACTION_PINGS = 2;

/** Reasons that stop pings on a prompt large enough to warm; each logs once per change. */
const NOTED_SKIPS = new Set([
  "route changed",
  "fast mode auto",
  "model unavailable",
  "near context limit",
  "no known warmable lifetime",
  "prewarm unsupported on the ultrafast tier",
  "not interactive",
]);
const MAX_NOTED_SKIPS = 256;

type Route = { provider: string; model: string };

/** One idle stretch on one prefix, as read from the row and transcript at a wake. */
type Series = {
  anchorEntryId: string;
  route: Route;
  ttlMs: number;
  maxPings: number;
  pings: number;
  /** The last human interaction; the series ends 12 hours after it. */
  interactionAt: number;
  promptTokens: number;
  /** Set when the series ends with an idle summary. */
  compaction?: { settings: CompactionSettings; contextWindow: number };
  /** A person started the last turn, so an ordinary ping is eligible without the summary. */
  interactive: boolean;
  /** An operator copied this chat; a prewarm cannot rebuild its switch view. */
  copiedChat: boolean;
  /** Whether this route's next request replays these messages whole, not a switch view. */
  replaysWhole: (messages: readonly AgentMessage[]) => boolean;
  /** Whether the foreground history window keeps every one of these messages. */
  windowCovers: (messages: readonly AgentMessage[]) => boolean;
};

// Omit tool result bodies: the plan reads usage and timestamps only.
const TRANSCRIPT_LIMITS = {
  maxBytes: 8_388_608,
  maxEvents: 20_000,
  toolResultOverflow: "omit",
} as const;

/**
 * Ski-rental bound: pings stop before they cost more than half of one rewrite, which saves
 * `write − read` per prompt token when the user returns warm. Prices per token of one tier.
 */
export function resolvePromptCacheKeepWarmMaxPings(
  cost: { input?: number; cacheRead?: number; cacheWrite?: number } | undefined,
  ttlMs: number,
): number {
  const input = cost?.input ?? 0;
  const read = cost?.cacheRead ?? 0;
  if (!(input > 0 && read > 0)) {
    return UNPRICED_PINGS;
  }
  // The 1h write tier costs 2x input, as usage pricing charges it.
  const write = ttlMs >= MAX_WARM_TTL_MS ? 2 * input : Math.max(cost?.cacheWrite ?? 0, input);
  // The epsilon keeps decimal prices such as 4.8 / 0.4 from flooring to 11.
  const pings = Math.floor((write - read) / (2 * read) + 1e-9);
  return Math.min(MAX_PINGS, Math.max(1, pings));
}

/** After a start, sessions active within the longest warmable lifetime may still be warm. */
async function recoverCandidates(cfg: OpenClawConfig, now: number): Promise<void> {
  const targets = await resolveAllAgentSessionStoreTargetsAsync(cfg);
  for (const target of targets) {
    const keys = await readPromptCacheRecoveryKeysInWorker(target, now - MAX_WARM_TTL_MS);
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
  }
}

type Plan = { series: Series; touchAt: number; source: TranscriptEntryAnchor | undefined };

/**
 * What the row's prewarm record still says about this transcript. Its count stands until a
 * human turn after the last prewarm (an automation turn re-anchors the same idle stretch; a
 * reset or new transcript starts with a human turn); its time is a cache touch only for the
 * tail reply and route it warmed.
 */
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

/** Reads the stored facts and returns the session's plan, or why it gets no ping. */
async function readPlan(
  cfg: OpenClawConfig,
  candidate: Candidate,
  entry: SessionEntry,
  held: PromptCacheIdleCompaction | undefined,
  signal: AbortSignal,
  /** Receives the route that answered the last settled reply, once read. */
  observed: { answering?: { provider: string; model: string } } = {},
): Promise<Plan | string> {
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
  const branch = manager.getBranch();
  const { model } = resolveSessionForkModel({ cfg, agentId: candidate.agentId, entry });
  const contextEngine = normalizePluginsConfig(cfg.plugins).slots.contextEngine;
  const idleEnabled =
    cfg.agents?.defaults?.compaction?.idle !== false &&
    cfg.agents?.defaults?.compaction?.enabled !== false &&
    (!contextEngine || contextEngine === defaultSlotIdForKey("contextEngine")) &&
    !(entry.chatType === "direct" && getMemoryProviderRuntime());
  if (
    held &&
    idleEnabled &&
    model?.provider === held.route.provider &&
    model.model === held.route.model &&
    model.authProfileId === held.route.authProfileId &&
    matchesIdleCompactionHistory(
      held,
      scope.storePath === held.source.storePath
        ? scope
        : await readActiveTranscriptEntryAnchorAsync(
            { ...scope, entryId: held.source.entryId },
            signal,
          ),
      manager,
      branch,
    )
  ) {
    return "idle summary held";
  }
  const lastMessageIndex = branch.findLastIndex((item) => item.type === "message");
  const last = branch[lastMessageIndex];
  const settled = readSettledReply(branch, entry.status === "done");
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
  if (model?.provider !== route.provider || model.model !== route.model) {
    return "route changed";
  }
  // Auto mode picks the tier from a run's own clock; a fresh prewarm run cannot recover the
  // tier the parent's last request used, so it could write a cold cache on the other tier.
  const fastMode = resolveFastModeState({
    cfg,
    provider: route.provider,
    model: route.model,
    agentId: candidate.agentId,
    sessionEntry: entry,
    sessionModel: resolveSessionSpeedModelRef(cfg, entry, candidate.agentId),
  });
  if (fastMode.requestMode === "auto") {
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
  const contextWindow = resolveContextWindowInfo({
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
  if (promptTokens >= maxPromptTokens) {
    return "near context limit";
  }
  const api = resolved.model.api;
  if (api !== "anthropic-messages" && !isOpenAIResponsesApi(api)) {
    return "no known warmable lifetime";
  }
  const extraParams = resolveExtraParams({
    cfg,
    provider: route.provider,
    modelId: route.model,
    agentId: candidate.agentId,
  });
  // OpenAI rejects `prompt_cache_options.prewarm` on the ultrafast tier (400 unsupported_value),
  // and a rejected prewarm pauses every session on the provider. Decide on the tier the fork asks
  // for, before any model restriction: a model without Ultrafast refuses the request rather than
  // sending Fast.
  const requestedTier = resolveOpenAIResponsesRequestServiceTier(resolved.model, {
    ...extraParams,
    fastMode: fastMode.requestMode,
  });
  if (requestedTier === "ultrafast") {
    return "prewarm unsupported on the ultrafast tier";
  }
  const ttlMs = resolvePromptCacheLifetimeMs({
    model: resolved.model,
    route,
    readBranch: () => branch,
    retention: parseCacheRetention(extraParams?.cacheRetention),
    promptCacheTtl: extraParams?.promptCacheTtl,
  });
  if (ttlMs === undefined || ttlMs > MAX_WARM_TTL_MS) {
    return "no known warmable lifetime";
  }
  const anchorAt = reply.timestamp;
  // A person started the turn that made the last request: the row records an interaction at
  // (chat) or after (agent command) that turn's input. Automation and event turns record none.
  const turnInput = branch[findTurnInputIndex(branch, settled.index)];
  const inputAt = turnInput?.type === "message" ? turnInput.message.timestamp : undefined;
  let turnStartedAt = typeof inputAt === "number" ? inputAt : anchorAt;
  let interactionAt = entry.lastInteractionAt;
  if (handoff) {
    const origin = await readHandoffOrigin(branch, settled.index, candidate);
    if (!origin) {
      return "not interactive";
    }
    turnStartedAt = origin.inputAt;
    // A child's report never starts or extends the person's time: a re-yield keeps the
    // delegation's interaction, so the series keeps its original expiry.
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
    !handoff && idleEnabled && promptTokens >= IDLE_COMPACTION_MIN_PROMPT_TOKENS;
  // The plan reads a bounded suffix. Where a switch view it missed would make every ping
  // ineligible (a copied chat's, or an automation session's on its way to a summary), the
  // whole history is checked before the first ping.
  const replayModel = resolved.model;
  // The foreground request reads this window of the history: heartbeat rows filtered and the
  // conversation's history-turn limit applied.
  const historyLimit = getHistoryLimitFromSessionKey(candidate.sessionKey, cfg, {
    accountId: deliveryContextFromSession(entry)?.accountId,
    peerId: (await resolveCurrentSessionPrimaryConversation(scope))?.routeContext?.peerId,
    chatType: entry.chatType,
  });
  const groupConsecutiveUserTurns =
    shouldMergeConsecutiveTurns(replayModel.api) &&
    resolveTranscriptPolicy({
      modelApi: replayModel.api,
      provider: route.provider,
      modelId: route.model,
      model: replayModel,
      config: cfg,
      workspaceDir: resolveAgentWorkspaceDir(cfg, candidate.agentId),
    }).validateAnthropicTurns;
  const maxActiveTranscriptBytes = resolveMaxActiveTranscriptBytes(cfg);
  const replaysWhole = (messages: readonly AgentMessage[]) =>
    replaysWholeHistory({
      messages: limitHistoryTurns(filterHeartbeatTranscriptArtifacts([...messages]), historyLimit, {
        groupConsecutiveUserTurns,
      }),
      route: `${route.provider}/${route.model}`,
      maxBytes: handoffMaxBytes(contextWindow, maxActiveTranscriptBytes),
      maxSerializedBytes: maxActiveTranscriptBytes,
      now: Date.now(),
      cacheLifetimeMs: (history) =>
        resolveReplayCacheLifetimeMs({
          model: replayModel,
          route,
          history,
          retention: parseCacheRetention(extraParams?.cacheRetention),
          promptCacheTtl: extraParams?.promptCacheTtl,
        }),
    });
  const contextMessages = manager.buildSessionContext().messages;
  const switchView =
    !replaysWhole(contextMessages) ||
    ((copiedChat || (!interactive && summaryCandidate)) &&
      !replaysWhole(
        (await SessionManager.openModelContextAsync(scope, { signal })).buildSessionContext()
          .messages,
      ));
  if (copiedChat && switchView) {
    return "copied chat fork with a switch view";
  }
  // With `compaction.idle` on, large sessions of every kind keep-warm admits end with an idle
  // summary, unless compaction is off or a selected context engine may own it.
  // A session whose next request on this route is a bounded switch view only pings: the pings
  // warm that view, and an idle summary would read the whole history instead.
  // The summary request reads the foreground window, but its cut replaces all history before
  // the kept tail, so a window that leaves out earlier messages only pings.
  const windowCovers = (messages: readonly AgentMessage[]) => {
    const filtered = filterHeartbeatTranscriptArtifacts([...messages]);
    return (
      limitHistoryTurns(filtered, historyLimit, { groupConsecutiveUserTurns }).length ===
      filtered.length
    );
  };
  let compaction: Series["compaction"];
  if (summaryCandidate && !switchView && windowCovers(contextMessages)) {
    const settings = createPreparedEmbeddedAgentSettingsManager({
      agentId: candidate.agentId,
      sessionId: entry.sessionId,
      cwd: resolveAgentWorkspaceDir(cfg, candidate.agentId),
      agentDir: resolveAgentDir(cfg, candidate.agentId),
      cfg,
      contextTokenBudget: contextWindow,
    }).getCompactionSettings();
    compaction = settings.enabled ? { settings, contextWindow } : undefined;
  }
  if (!compaction && !interactive) {
    return "not interactive";
  }
  const { pings, pingedAt } = readStoredPromptCacheKeepWarm(entry, last.id, route);
  const series: Series = {
    anchorEntryId: last.id,
    route,
    ttlMs,
    maxPings: resolvePromptCacheKeepWarmMaxPings(resolved.model.cost, ttlMs),
    pings,
    // An automation-driven session's idle stretch starts at its last reply.
    interactionAt: compaction
      ? Math.max(entry.lastInteractionAt ?? 0, anchorAt)
      : (interactionAt ?? anchorAt),
    promptTokens,
    ...(compaction ? { compaction } : {}),
    interactive,
    copiedChat,
    replaysWhole,
    windowCovers,
  };
  const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: last.id }, signal);
  return { series, touchAt: Math.max(anchorAt, pingedAt), source };
}

/** The input that started the turn ending before `end`; steering joins a running turn. */
function findTurnInputIndex(branch: ReturnType<SessionManager["getBranch"]>, end: number): number {
  return branch.findLastIndex(
    (item, index) =>
      index < end &&
      item.type === "message" &&
      item.message.role === "user" &&
      !isSteeredTurnInput(item.message),
  );
}

/** A person's input, with its time; a scheduled job's, another session's or a report's is not. */
function readPersonInputAt(item: ReturnType<SessionManager["getBranch"]>[number] | undefined) {
  if (item?.type !== "message" || typeof item.message.timestamp !== "number") {
    return undefined;
  }
  const provenance = normalizeInputProvenance(Reflect.get(item.message, "provenance"));
  return isHostGeneratedInputProvenance(provenance) ? undefined : item.message.timestamp;
}

/**
 * When a person started the delegation a handoff waits on. A turn a child's report started
 * continues the turn that spawned the children still awaited, which the registry records; a
 * scheduled, peer-session, mixed or no longer recorded origin gets none, and so does a handoff
 * that nothing can resume: a child that can no longer complete, or no child or armed command.
 */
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
  // The spawning run's first row it owns; its input is the turn input right before it. Another
  // run's row in between means the spawning run recorded no input of its own.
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

/**
 * The reply a ping repeats: a final reply, or a sessions_yield handoff once every call in its
 * batch has a result. The parent's next request, its children's results, extends that batch.
 * `runDone` says the session's last run finished without yielding.
 */
function readSettledReply(
  branch: ReturnType<SessionManager["getBranch"]>,
  runDone: boolean,
): { reply: AssistantHistoryMessage; index: number; handoff: boolean } | undefined {
  const batch = readTrailingToolBatch(branch);
  if (!batch) {
    return undefined;
  }
  const { assistant: reply, index } = batch;
  if (batch.results.length === 0 && !batch.withdrawnMail) {
    return reply.stopReason === "stop" ? { reply, index, handoff: false } : undefined;
  }
  // The runtime records the marker only after sessions_yield ended the turn. A yield that found
  // an earlier wake already armed ends it without one; a run that went on to ask the model is
  // not done, or has a later message.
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
  return reply.stopReason === "toolUse" && yielded && batch.outstanding.length === 0
    ? { reply, index, handoff: true }
    : undefined;
}

/** A JSON tool result's payload; the model's view of history keeps its text, not its details. */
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

function readWarmPrefix(usage: NormalizedUsage | undefined, promptTokens: number): boolean {
  const read = usage?.cacheRead ?? 0;
  return read > 0 && (usage?.cacheWrite ?? 0) <= read && read >= promptTokens / 2;
}

type SlotOutcome =
  | {
      ok: false;
      error: unknown;
      cancelled: boolean;
      /**
       * The full source refused the summary: the session's requests use a switch view, or the
       * history window leaves out messages its cut would replace.
       */
      refusedOnSource?: true;
    }
  | {
      ok: true;
      usage: NormalizedUsage | undefined;
      /** An idle summary that passed validation, and when its last response ended. */
      summary?: {
        result: CompactionResult;
        endedAt: number;
        expiresAt: number;
        personalProfile?: string;
      };
    };

/**
 * The idle summary: the compaction checkpoint instruction sent as a fork of the session's own
 * request, so it reads the warm cache like a ping. It regenerates once on a structural failure
 * and never falls back to a cold request, which would cost what the summary saves.
 */
async function summarizeIdleSession(params: {
  cfg: OpenClawConfig;
  source: NonNullable<Plan["source"]>;
  model: { provider: string; model: string; authProfileId?: string };
  requester: SessionForkRequester;
  workspaceDir: string;
  compaction: NonNullable<Series["compaction"]>;
  expiresAt: number;
  series: Pick<Series, "promptTokens" | "ttlMs" | "replaysWhole" | "windowCovers">;
  signal: AbortSignal;
}): Promise<SlotOutcome> {
  const { cfg, source, model, compaction, signal } = params;
  const manager = await SessionManager.openModelContextAsync(source, { through: source, signal });
  // The plan reads a bounded suffix; another model's reply before it still makes this route's
  // requests a switch view, which a whole-history summary request would not reuse, and older
  // turns before it can fall outside the window the summary request reads.
  const sourceMessages = manager.buildSessionContext().messages;
  if (!params.series.replaysWhole(sourceMessages)) {
    return {
      ok: false,
      error: "the history uses a switch view",
      cancelled: true,
      refusedOnSource: true,
    };
  }
  if (!params.series.windowCovers(sourceMessages)) {
    return {
      ok: false,
      error: "the history window leaves out messages the summary would replace",
      cancelled: true,
      refusedOnSource: true,
    };
  }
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
  let usage: NormalizedUsage | undefined;
  let failure: SlotOutcome | undefined;
  let endedAt: number | undefined;
  let expiresAt = params.expiresAt;
  const result = await runCheckpointCompaction({
    preparation,
    source: {
      messages: collectCheckpointMessages(pathEntries, preparation, (message) =>
        entryByMessage.get(message),
      ),
      previousSummary: preparation.previousSummary,
      historyDropped:
        manager.startsAfterOmittedHistory() &&
        !pathEntries.some((entry) => entry.type === "compaction"),
    },
    toolNames: new Set(pin.tools.map((tool) => tool.name)),
    additionalInstructions: buildCoreCompactionInstructions(
      undefined,
      preparation.latestUnresolvedUserRequest,
    ),
    warm: async (instruction, requestSignal): Promise<CheckpointReply> => {
      let started = false;
      const outcome = await runSessionFork(
        {
          config: cfg,
          source,
          prompt: instruction,
          tools: [],
          runId: `prompt-cache-keep-warm-${randomUUID()}`,
          owner: "core:prompt-cache-keep-warm",
          model,
          workspaceDir: params.workspaceDir,
          requester: params.requester,
          timeoutMs: resolveCompactionTimeoutMs(cfg),
          cachedReply: true,
          abortSignal: requestSignal,
          assertCallerCurrent: () => {
            if (!started && Date.now() > expiresAt - EGRESS_MARGIN_MS) {
              throw new Error("Prompt cache idle summary reached the cache expiry before sending.");
            }
          },
          onExecutionPhase: ({ phase }) => {
            started ||= phase === "model_call_started";
          },
        },
        async (settled) => settled,
      );
      if (!outcome.ok) {
        failure ??= outcome;
        throw outcome.error;
      }
      endedAt = Date.now();
      usage = outcome.result.meta.agentMeta?.lastCallUsage ?? outcome.result.meta.agentMeta?.usage;
      if (readWarmPrefix(usage, params.series.promptTokens)) {
        expiresAt = endedAt + params.series.ttlMs;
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
  return {
    ok: true,
    usage,
    ...(result
      ? {
          summary: {
            result,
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

/** One candidate at its due time: plan, wait, lapse, ping or summarize. Returns its next wake. */
async function processCandidate(
  cfg: OpenClawConfig,
  candidate: Candidate,
  signal: AbortSignal,
): Promise<number | undefined> {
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
  const held = state.held.get(key, target);
  if (held?.pendingAppend) {
    return undefined;
  }
  const observed: { answering?: { provider: string; model: string } } = {};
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
  if (held && (heldOwn || isIdleSummaryDisabled(cfg))) {
    state.held.discard(key, held);
  }
  const { notedSkips } = state;
  const noted = `${key}\0${entry.sessionId}`;
  if (typeof plan === "string") {
    if (!NOTED_SKIPS.has(plan)) {
      log.debug(`No keep-warm for ${candidate.sessionKey}: ${plan}`);
    } else if (notedSkips.get(noted) !== plan) {
      notedSkips.delete(noted);
      notedSkips.set(noted, plan);
      for (const oldest of notedSkips.keys()) {
        if (notedSkips.size <= MAX_NOTED_SKIPS) {
          break;
        }
        notedSkips.delete(oldest);
      }
      log.info("Prompt cache keep-warm skipped", {
        sessionKeyHash: redactIdentifier(candidate.sessionKey),
        reason: plan,
      });
    }
    return undefined;
  }
  notedSkips.delete(noted);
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
    series.replaysWhole(
      (await SessionManager.openModelContextAsync(target, { signal })).buildSessionContext()
        .messages,
    )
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
  using preparation = summarize ? state.held.prepare(key, target, source.storePath) : undefined;
  const turn = await readSessionForkTurn(source, signal);
  const { model } = resolveSessionForkModel({
    cfg,
    agentId: candidate.agentId,
    entry,
    turnModel: turn?.model,
  });
  if (model?.provider !== series.route.provider || model.model !== series.route.model) {
    return undefined;
  }
  // A prewarm has no caller and runs no tools, so it never holds owner authority.
  const requester = { ...turn?.requester, senderIsOwner: false };
  const prepared = await prepareSessionFork({
    config: cfg,
    source,
    tools: [],
    model,
    workspaceDir: resolveAgentWorkspaceDir(cfg, candidate.agentId),
    requester,
  });
  const heldNow = state.held.get(key, target);
  if (!prepared || state.candidates.get(key) !== candidate || (heldNow && heldNow !== held)) {
    return undefined;
  }
  const startedAt = Date.now();
  let late = false;
  const ping = (): Promise<SlotOutcome> =>
    runSessionFork(
      {
        config: cfg,
        source,
        prompt: PREWARM_PROMPT,
        tools: [],
        runId: `prompt-cache-keep-warm-${randomUUID()}`,
        owner: "core:prompt-cache-keep-warm",
        model,
        workspaceDir: prepared.workspaceDir,
        requester,
        timeoutMs: PING_TIMEOUT_MS,
        cachePrewarm: true,
        sourceTarget: target,
        abortSignal: signal,
        // A late wake must not pay to write a cache that already expired.
        assertCallerCurrent: () => {
          if (Date.now() > expiresAt - EGRESS_MARGIN_MS) {
            late = true;
            throw new Error("Prompt cache keep-warm reached the cache expiry before sending.");
          }
        },
      },
      async (settled) =>
        settled.ok
          ? {
              ok: true as const,
              usage:
                settled.result.meta.agentMeta?.lastCallUsage ??
                settled.result.meta.agentMeta?.usage,
            }
          : late
            ? { ...settled, cancelled: true }
            : settled,
    );
  let outcome: SlotOutcome = summarize
    ? await summarizeIdleSession({
        cfg,
        source,
        model,
        requester,
        workspaceDir: prepared.workspaceDir,
        compaction: summarize,
        series,
        expiresAt,
        signal,
      })
    : await ping();
  // The full source can refuse a summary the bounded plan allowed: an interactive session pings
  // instead; an automation-driven one was eligible only for the summary, and a copied chat's
  // view cannot be rebuilt.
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
    if (!outcome.cancelled) {
      state.providerBackoffUntil.set(series.route.provider, Date.now() + PROVIDER_BACKOFF_MS);
      log.warn(
        `Prompt cache keep-warm failed for ${candidate.sessionKey}: ${formatErrorMessage(outcome.error)}`,
      );
    }
    return undefined;
  }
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
    !state.held.get(key, target) &&
    current &&
    !signal.aborted &&
    sameSessionTranscriptStorePath(current.storePath, candidate.storePath)
  ) {
    const { personalProfile, ...summary } = outcome.summary;
    const idle = { source, route: model, ...summary };
    if (current === candidate) {
      preparation.hold(idle);
      if (summarize) {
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
      if (
        !signal.aborted &&
        latest &&
        sameSessionTranscriptStorePath(latest.storePath, current.storePath) &&
        matchesIdleCompactionHistory(idle, source, manager, manager.getBranch())
      ) {
        preparation.hold(idle);
      }
    }
  }
  if (!readWarmPrefix(usage, series.promptTokens) || current !== candidate || signal.aborted) {
    return undefined;
  }
  const pings = series.pings + 1;
  await applySessionEntryOperation(
    {
      agentId: candidate.agentId,
      sessionKey: candidate.sessionKey,
      storePath: candidate.storePath,
    },
    {
      kind: "fields",
      patch: {
        promptCacheKeepWarm: {
          anchorEntryId: series.anchorEntryId,
          provider: series.route.provider,
          model: series.route.model,
          lastPingAt: startedAt,
          pings,
        },
        promptCacheExpiresAt: startedAt + series.ttlMs,
      },
    },
    // Bookkeeping: the session's activity order and maintenance stay as they were.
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
  // The summary ends the series: further pings would keep the cache warm and it would never apply.
  return !summarize && pings < series.maxPings ? startedAt + series.ttlMs - leadMs : undefined;
}

/**
 * Cron maintenance's keep-warm pass: recovers candidates once after start, then handles the
 * due ones one at a time. Returns the next wake time.
 */
export async function runPromptCacheKeepWarm(signal: AbortSignal): Promise<number> {
  const cfg = getRuntimeConfig();
  if (cfg.agents?.defaults?.promptCacheKeepWarm === false) {
    clearPromptCacheKeepWarmState();
    return Infinity;
  }
  if (isMemoryPressureHigh()) {
    return Date.now() + 60_000;
  }
  if (!state.recovered) {
    state.recovered = true;
    await runWithGatewayIndependentRootWorkAdmission(
      () => recoverCandidates(cfg, Date.now()),
      "prompt-cache-keep-warm",
      signal,
    ).catch((error: unknown) => {
      log.warn(`Prompt cache keep-warm recovery failed: ${formatErrorMessage(error)}`);
    });
  }
  // Map iteration tolerates the deletes below and visits candidates noted during a ping.
  for (const [key, candidate] of state.candidates) {
    if (signal.aborted) {
      break;
    }
    if (candidate.dueAtMs > Date.now()) {
      continue;
    }
    let next: number | undefined;
    try {
      next = await runWithGatewayIndependentRootWorkAdmission(
        () => processCandidate(cfg, candidate, signal),
        "prompt-cache-keep-warm",
        signal,
      );
    } catch (error) {
      if (!signal.aborted) {
        log.debug(
          `Prompt cache keep-warm skipped ${candidate.sessionKey}: ${formatErrorMessage(error)}`,
        );
      }
    }
    // A transcript change during the pass replaced this candidate; keep the newer one.
    if (state.candidates.get(key) !== candidate) {
      continue;
    }
    if (next === undefined) {
      state.candidates.delete(key);
    } else {
      candidate.dueAtMs = next;
    }
  }
  return nextDueAtMs();
}
