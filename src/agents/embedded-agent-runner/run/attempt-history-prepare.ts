import { resolveMaxTokensParam } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { projectSessionEntryMessage } from "../../../../packages/agent-core/src/harness/session/session.js";
import { filterHeartbeatTranscriptArtifacts } from "../../../auto-reply/heartbeat-filter.js";
import { accountSessionGoalUsage } from "../../../config/sessions/goals-transitions.js";
import { hasSessionActiveAutoModelFallback } from "../../../config/sessions/model-override-provenance.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { isExplicitChatFork } from "../../../config/sessions/session-entry-lineage.js";
import {
  readSessionEntryInWorker,
  readSessionEntrySummariesInWorker,
} from "../../../config/sessions/session-entry-read-runtime.js";
import {
  selectBoundedModelRequests,
  type ModelContextRequest,
} from "../../../config/sessions/session-model-context-window.js";
import {
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import { isOwnedTranscriptPayload } from "../../../config/sessions/transcript-json.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import { resolveMaxActiveTranscriptBytes } from "../../../context-engine/transcript-byte-limit.js";
import { scheduledNoticePrompt } from "../../../infra/scheduled-notice.js";
import { isPromptCacheKeepWarmSessionKey } from "../../../sessions/prompt-cache-recovery.js";
import { projectRecordedModelPrompt } from "../../../sessions/user-turn-transcript.message.js";
import { freezeJsonSnapshot } from "../../../shared/immutable-data.js";
import { resolveEffectiveCompactionReserveTokens } from "../../agent-compaction-constants.js";
import { listProfilesForProvider } from "../../auth-profiles/profile-list.js";
import { ensureAuthProfileStoreAsync } from "../../auth-profiles/store-runtime.js";
import { waitForHeldSummary } from "../../context-pressure.js";
import { shouldMergeConsecutiveTurns } from "../../embedded-agent-helpers/turns.js";
import { prepareHarnessContextEnginePrompt } from "../../harness/context-engine-lifecycle.js";
import {
  type ContextHandoffRecord,
  type ModelSwitch,
  mayUseSwitchView,
  hasConfiguredHandoffCap,
  readModelSwitch,
  resolveHandoffMaxBytes,
  selectSwitchView,
  sendsWholeHistoryOnSwitch,
} from "../../harness/context-handoff.js";
import {
  historyLengthBeforeUser,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "../../internal-runtime-context.js";
import { isLocalBaseUrl } from "../../model-catalog-route.js";
import {
  appliesOwnIdleSummary,
  IDLE_COMPACTION_MIN_PROMPT_TOKENS,
  isIdleSummaryDisabled,
  readsForeignIdleSummary,
} from "../../prompt-cache-idle-compaction.js";
import {
  readOwedNotesSource,
  restoreHeldIdleSummary,
} from "../../prompt-cache-idle-summary-store.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentMessage } from "../../runtime/index.js";
import { resolveSessionModelRef } from "../../session-model-ref.js";
import { agentSessionQueuePromptContext } from "../../sessions/agent-session-prompting.js";
import {
  readCompactionOutputLimit,
  requiredReplyTokens,
} from "../../sessions/compaction/request-budget.js";
import {
  SAFETY_MARGIN,
  createFreshLlmBoundaryTokenEstimator,
  estimateVariableRequestTokens,
} from "../../sessions/context-token-pressure.js";
import { sessionManagerInheritedMessages } from "../../sessions/session-manager-current-turn.js";
import { resolveUtilityCheckpointRoute } from "../../utility-checkpoint.js";
import { resolveReplayCacheLifetimeMs } from "../cache-ttl.js";
import { getHistoryLimitFromSessionKey, limitHistoryTurns } from "../history.js";
import { log } from "../logger.js";
import { describePastProjectMoves } from "../project-move-replay.js";
import { declarePromptHistoryRewrite } from "../prompt-cache-observability.js";
import { sanitizeSessionHistory, validateReplayTurns } from "../replay-history.js";
import {
  bindToolResultPromptProjectionKeys,
  TOOL_RESULT_PROJECTION_KEY,
} from "../tool-result-projection-key.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import { buildAfterTurnRuntimeContext } from "./attempt-prompt-helpers.js";
import { loadAttemptSessionEntryAfterQuotaMaintenance } from "./attempt-transcript-helpers.js";
import { projectCopiedForkMessages } from "./fork-working-context.js";
import type { CompactedTurnRetry, EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { requestImagePressure } from "./request-image-pressure.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

async function shrinkCompactedTurn(
  turn: AgentMessage[],
  origins: Map<unknown, AgentMessage>,
  input: EmbeddedAttemptExecutionPhaseInput,
  retry: CompactedTurnRetry,
) {
  const { attempt } = input;
  const { contextTokenBudget, toolMetas } = retry;
  const { agentSession, state, transport } = input.prepared.sessionRuntime;
  const reserveTokens = resolveEffectiveCompactionReserveTokens({
    contextTokenBudget,
    reserveTokens: agentSession.settingsManager.getCompactionReserveTokens(),
  });
  const estimateMessage = requestImagePressure(attempt.model).message;
  const estimate = createFreshLlmBoundaryTokenEstimator({
    systemPrompt: state.systemPromptText,
    tools: agentSession.activeSession.agent.state.tools,
    retainCompletionUsage: true,
    safetyMargin: 1,
    estimateMessage,
  });
  let tokens = estimate({
    messages: turn.map((message) => projectRecordedModelPrompt(message)),
    prompt: "",
  });
  const budget = contextTokenBudget - reserveTokens;
  const historyBudget = (limit: number) => ({
    contextTokens: contextTokenBudget,
    reserveTokens,
    tokenBudget: Math.max(1, limit - tokens),
  });
  if (tokens <= budget) {
    return historyBudget(budget);
  }
  const maxTokens = resolveMaxTokensParam(transport.effectiveExtraParams);
  const limit = readCompactionOutputLimit(
    await transport.resolveOutputTokens?.(attempt.model, {
      maxTokens,
      hasTools: Boolean(agentSession.activeSession.agent.state.tools?.length),
    }),
  );
  const window = Math.min(contextTokenBudget, limit.contextWindow ?? contextTokenBudget);
  const reply =
    requiredReplyTokens(window, limit) ?? maxTokens ?? attempt.model.maxTokens ?? reserveTokens;
  const capacity = window - limit.additionalInputTokens - Math.min(reserveTokens, reply);
  if (tokens <= capacity) {
    return historyBudget(budget);
  }
  const target = Math.floor(capacity / SAFETY_MARGIN);
  const safe = new Map<string, string | undefined>();
  for (const tool of toolMetas) {
    const id = tool.toolCallId;
    if (id) {
      const eligible =
        tool.replaySafe === true && !tool.isError && !tool.asyncStarted && !tool.codeModeSuspended;
      safe.set(id, eligible && !safe.has(id) ? tool.toolName : undefined);
    }
  }
  const results = new Map<string, number | undefined>();
  for (const [index, message] of turn.entries()) {
    if (message.role !== "toolResult" || message.isError) {
      continue;
    }
    const original = origins.get(Reflect.get(message, TOOL_RESULT_PROJECTION_KEY));
    if (original?.role === "toolResult" && safe.get(original.toolCallId) === original.toolName) {
      const id = original.toolCallId;
      results.set(id, results.has(id) ? undefined : index);
    }
  }
  const latest = turn.findLastIndex((message) => message.role === "toolResult");
  for (const index of results.values()) {
    if (index === undefined || index === latest || turn[index]?.role !== "toolResult") {
      continue;
    }
    const message = turn[index];
    const omitted: AgentMessage = {
      ...message,
      content: [{ type: "text", text: "[Tool result body omitted. You can re-run this read.]" }],
    };
    const saved = estimateMessage(message) - estimateMessage(omitted);
    if (saved > 0) {
      turn[index] = omitted;
      tokens -= saved;
      if (tokens <= target) {
        break;
      }
    }
  }
  return historyBudget(Math.min(budget, target));
}

function boundSettledFinalizationMessages(attempt: EmbeddedRunAttemptInternalParams) {
  const timestamp = new Date(0).toISOString();
  const requests: ModelContextRequest[] = attempt.settledTurnFinalizationMessages!.map(
    (message, index) => ({
      entry: {
        type: "message",
        id: String(index),
        parentId: index ? String(index - 1) : null,
        timestamp,
        message,
        seq: index,
      },
      omitCheckpoint: false,
    }),
  );
  const project = (request: ModelContextRequest) => {
    const message = request.entry.type === "message" ? request.entry.message : undefined;
    return message?.role === "toolResult" && request.toolResultOmission
      ? { ...message, content: [{ type: "text" as const, text: request.toolResultOmission }] }
      : message!;
  };
  return selectBoundedModelRequests(
    requests,
    (selected) =>
      new Map(
        selected.map((request) => [
          request.entry,
          Buffer.byteLength(JSON.stringify(project(request)), "utf8") + 1,
        ]),
      ),
    resolveEmbeddedSessionContextLimits(attempt),
  ).map(project);
}

/**
 * Transcript identity of a replay copy that projection replaced: role and time, plus the call
 * id for a tool result, since parallel results can share a millisecond.
 */
function replayIdentity(message: AgentMessage): string {
  const time = Reflect.get(message, "timestamp");
  return message.role === "toolResult"
    ? `toolResult:${message.toolCallId}:${time}`
    : `${message.role}:${time}`;
}

export async function prepareEmbeddedAttemptHistory(
  input: EmbeddedAttemptExecutionPhaseInput,
  assertActive: SessionSourceAssertion,
) {
  const { attempt, activeContextEngine, isRawModelRun } = input;
  const {
    agentSession: {
      activeSession,
      compactionEnabled,
      settingsManager,
      setActiveSessionSystemPrompt,
    },
    boundary: { orphanRepair },
    cacheTrace,
    isOpenAIResponsesApi,
    sessionManager,
    transcriptPolicy,
    transport,
  } = input.prepared.sessionRuntime;
  const { capabilityToolNames, replayAllowedToolNames } =
    input.prepared.toolCatalog.toolSearchRunPlan;
  const { effectiveCwd, effectiveWorkspace, sessionAgentId } = input.setup;
  const sandboxed = input.setup.sandbox?.enabled === true;
  const isSettledTurnFinalization = attempt.operation === "settled-tool-finalization";
  const admission = attempt.userTurnTranscriptRecorder?.getAdmissionReceipt();
  const projectsTools =
    activeContextEngine?.info.ownsCompaction &&
    activeContextEngine.info.activeTurnProjection === "tool-results";
  let retryBudget: Awaited<ReturnType<typeof shrinkCompactedTurn>> | undefined;
  let activeTurn: typeof activeSession.messages | undefined;
  let explicitChatFork = false;
  // The request carries a switch view, not the branch a compaction cut replaces.
  let projectedHistory = false;
  let windowedHistory = false;
  // The switch view this request opens its route's run with, which its replies record.
  let handoffRecord: ContextHandoffRecord | undefined;
  let modelSwitch: (ModelSwitch & { previousAvailable: boolean }) | undefined;
  let systemPromptText = input.prepared.sessionRuntime.state.systemPromptText;
  const setSystemPrompt = (nextSystemPrompt: string) => {
    systemPromptText = nextSystemPrompt;
    setActiveSessionSystemPrompt(nextSystemPrompt);
  };

  if (isRawModelRun) {
    activeSession.agent.reset();
    setSystemPrompt("");
    cacheTrace?.recordStage("session:raw-model-run", {
      messages: activeSession.messages,
      system: systemPromptText,
    });
  } else {
    const replayContext = () => ({
      modelApi: attempt.model.api,
      modelId: attempt.modelId,
      provider: attempt.provider,
      config: attempt.config,
      workspaceDir: effectiveWorkspace,
      env: process.env,
      model: attempt.model,
      sessionId: attempt.sessionId,
      policy: transcriptPolicy,
    });
    const storePath =
      attempt.sessionTarget?.storePath ??
      resolveSessionStorePathCore(attempt.config?.session?.store, {
        agentId: sessionAgentId,
      });
    const sessionEntry =
      attempt.sessionKey && attempt.sessionPersistence !== "detached" && !isSettledTurnFinalization
        ? await loadAttemptSessionEntryAfterQuotaMaintenance(
            { agentId: sessionAgentId, storePath, sessionKey: attempt.sessionKey },
            assertActive,
          )
        : undefined;
    // A summary keep-warm stored before a Gateway restart is held again, for the request boundary
    // to apply on a cold return or discard on a warm one.
    if (attempt.sessionKey && sessionEntry?.idleSummary) {
      restoreHeldIdleSummary({
        key: promptCacheKeepWarmCandidateKey(sessionAgentId, attempt.sessionKey),
        target: sessionManager.getSessionTarget(),
        entry: sessionEntry,
        row: { agentId: sessionAgentId, sessionKey: attempt.sessionKey, storePath },
        config: attempt.config,
      });
    }
    const inherited =
      attempt.sessionKey &&
      sessionEntry?.forkSource &&
      sessionEntry.forkSource.entryId === undefined &&
      isExplicitChatFork(attempt.sessionKey, sessionEntry.createdVia, sessionEntry.spawnDepth)
        ? sessionManager[sessionManagerInheritedMessages]?.()
        : undefined;
    explicitChatFork = inherited !== undefined;
    let copiedHistory = inherited;
    if (attempt.sessionForkRequest?.recentHistory) {
      const messages = activeSession.messages;
      const lastUser = messages.findLastIndex(
        (message) => message.role === "user" && !message.operatorMessage,
      );
      copiedHistory = new WeakSet(messages.slice(0, Math.max(0, lastUser)));
    }
    const replaySource =
      isSettledTurnFinalization && attempt.settledTurnFinalizationMessages
        ? boundSettledFinalizationMessages(attempt)
        : copiedHistory
          ? projectCopiedForkMessages(activeSession.messages, copiedHistory)
          : activeSession.messages;
    const replayBound = bindToolResultPromptProjectionKeys(
      replaySource,
      input.prepared.sessionRuntime.toolResultPromptProjectionState,
    );
    // A tool result's projection key survives replay copies and provider id rewrites, so the
    // switch view can find the transcript row a sanitized result came from.
    const replayOrigins = new Map<unknown, AgentMessage>();
    replayBound.forEach((message, index) => {
      const key: unknown = Reflect.get(message, TOOL_RESULT_PROJECTION_KEY);
      if (key !== undefined) {
        replayOrigins.set(key, replaySource[index]!);
      }
    });
    const prior = await sanitizeSessionHistory({
      ...replayContext(),
      messages: replayBound,
      currentTurn: input.prepared.sessionRuntime.preparedUserTurnMessage,
      allowedToolNames: replayAllowedToolNames,
      sessionManager,
    });
    input.setup.prepStages.mark("history-sanitize");
    cacheTrace?.recordStage("session:sanitized", { messages: prior });
    let validated = await validateReplayTurns({
      ...replayContext(),
      messages: prior,
      preserveUserTurns: true,
    });
    input.setup.prepStages.mark("history-validation");

    if (
      attempt.sessionKey &&
      attempt.sessionPersistence !== "detached" &&
      !isSettledTurnFinalization
    ) {
      assertActive();
      if (
        sessionEntry?.priorWorkspace &&
        attempt.model.api === "openai-completions" &&
        !isLocalBaseUrl(attempt.model.baseUrl)
      ) {
        validated = describePastProjectMoves(validated);
      }
      const suspension = sessionEntry?.quotaSuspension;
      if (sessionEntry && suspension?.state === "resuming") {
        const alreadyPersisted = sessionManager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE &&
              asOptionalRecord(entry.details)?.quotaHandoffSuspendedAt === suspension.suspendedAt,
          );
        if (!alreadyPersisted) {
          const entries = await readSessionEntrySummariesInWorker({
            agentId: sessionAgentId,
            storePath,
            spawnedBy: attempt.sessionKey,
            fields: ["spawnedBy", "subagentRole"],
          });
          assertActive();
          const subagents = entries.flatMap(({ entry }) =>
            entry.spawnedBy === attempt.sessionKey
              ? [
                  {
                    sessionId: entry.sessionId,
                    role: entry.subagentRole,
                    lastStatus: entry.status,
                  },
                ]
              : [],
          );
          const hasSubagents = subagents.length > 0;
          const briefing = [
            "[SYSTEM HANDOFF] The previous model is no longer active and a fallback model is now active.",
            ...(hasSubagents
              ? [
                  "You are the new LEADER (Orchestrator). Do not perform tasks already delegated to subordinates.",
                  "",
                  "ACTIVE SUBORDINATE UNITS:",
                  subagents
                    .map(
                      (s) =>
                        `- Subagent ${s.sessionId} (${s.role ?? "leaf"}): ${s.lastStatus ?? "running"}`,
                    )
                    .join("\n"),
                ]
              : [
                  "Review the current state below and continue the conversation from where the previous model left off.",
                ]),
            "",
            "CURRENT STATE SUMMARY:",
            suspension.summary ?? "No recovery briefing was captured.",
            ...(hasSubagents
              ? [
                  "",
                  "INSTRUCTIONS:",
                  "1. Review the state and subordinate reports.",
                  "2. Provide strategic guidance and commands to subordinates.",
                  "3. Do not repeat work already performed by subordinates.",
                ]
              : []),
          ].join("\n");
          const entryId = await sessionManager.appendCustomMessageEntryAsync(
            SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
            briefing,
            false,
            {
              kind: "runtime-context",
              turnScoped: false,
              replay: "append",
              quotaHandoffSuspendedAt: suspension.suspendedAt,
            },
            Date.now(),
          );
          assertActive();
          if (entryId) {
            const persisted = sessionManager.getBranch().find((entry) => entry.id === entryId);
            const message = persisted ? projectSessionEntryMessage(persisted) : undefined;
            if (message) {
              const currentUserKey =
                input.prepared.sessionRuntime.preparedUserTurnMessage?.idempotencyKey ??
                admission?.idempotencyKey;
              const savedUserRestoredByPrompt =
                currentUserKey !== undefined &&
                !validated.some(
                  (candidate) =>
                    candidate.role === "user" &&
                    "idempotencyKey" in candidate &&
                    candidate.idempotencyKey === currentUserKey,
                ) &&
                sessionManager
                  .getBranch()
                  .some(
                    (entry) =>
                      entry.type === "message" &&
                      entry.message.role === "user" &&
                      "idempotencyKey" in entry.message &&
                      entry.message.idempotencyKey === currentUserKey,
                  );
              const queuePromptContext = Reflect.get(activeSession, agentSessionQueuePromptContext);
              if (savedUserRestoredByPrompt && typeof queuePromptContext === "function") {
                queuePromptContext.call(activeSession, message);
              } else {
                validated.push(message);
              }
            }
          }
        }
        await patchSessionEntryCore(
          { agentId: sessionAgentId, storePath, sessionKey: attempt.sessionKey },
          (entry) => {
            if (
              entry.sessionId !== sessionEntry.sessionId ||
              entry.quotaSuspension?.state !== "resuming"
            ) {
              return null;
            }
            return {
              quotaSuspension: { ...entry.quotaSuspension, state: "active" },
            };
          },
          {
            skipMaintenance: true,
            takeCacheOwnership: true,
            ...sessionEntryCommitGuardOptions(assertActive),
          },
        );
        assertActive();
      }
    }

    // After a model switch (explicit or fallback), a large history becomes a bounded,
    // deterministic view; the transcript is unchanged. Context engines own their assembly.
    // A prewarm or an idle summary rebuilds the same view under its source session, so it sends
    // the prefix the session's own turns and pings cached. Other forks read the history whole.
    const cacheReadFork =
      attempt.sessionForkRequest?.cachePrewarm === true ||
      attempt.sessionForkRequest?.cachedReply === true;
    const viewSessionKey = cacheReadFork ? attempt.sandboxSessionKey : attempt.sessionKey;
    // A copied chat fork's own turns bypass the view, so its prewarm does too.
    const sourceEntry =
      cacheReadFork && viewSessionKey
        ? await readSessionEntryInWorker(
            { agentId: sessionAgentId, storePath, sessionKey: viewSessionKey },
            assertActive,
          )
        : undefined;
    const sourceCopiedFork =
      viewSessionKey !== undefined &&
      sourceEntry?.forkSource !== undefined &&
      sourceEntry.forkSource.entryId === undefined &&
      isExplicitChatFork(viewSessionKey, sourceEntry.createdVia, sourceEntry.spawnDepth);
    const historyGuardRequiresCompaction =
      !cacheReadFork &&
      !isSettledTurnFinalization &&
      compactionEnabled &&
      attempt.trigger !== "memory" &&
      !activeContextEngine?.info.ownsCompaction &&
      sessionManager.getHistoryGuardPressure?.(resolveEmbeddedSessionContextLimits(attempt))
        ?.shouldCompact;
    const switchViewEligible =
      !historyGuardRequiresCompaction &&
      !isSettledTurnFinalization &&
      viewSessionKey !== undefined &&
      (cacheReadFork || attempt.sessionPersistence !== "detached") &&
      !explicitChatFork &&
      !sourceCopiedFork &&
      (!activeContextEngine || activeContextEngine.info.id === "legacy");
    const route = `${attempt.provider}/${attempt.modelId}`;
    let limited = validated;
    if (!isSettledTurnFinalization) {
      const heartbeatFiltered = filterHeartbeatTranscriptArtifacts(validated);
      // After a switch or fallback the admitted turn is sent whole and once: it is split off
      // before the channel's history window and travels beside the history, which alone the
      // window, the view and the final transcript cut bound.
      const start = historyLengthBeforeUser(
        heartbeatFiltered,
        activeContextEngine &&
          (attempt.preserveActiveTurn ||
            (switchViewEligible && mayUseSwitchView(heartbeatFiltered, route, replaySource)))
          ? admission?.idempotencyKey
          : undefined,
      );
      if (start < heartbeatFiltered.length) {
        activeTurn = heartbeatFiltered.slice(start);
        const retry = attempt.preserveActiveTurn;
        if (
          typeof retry === "object" &&
          activeContextEngine?.info.ownsCompaction &&
          !projectsTools
        ) {
          retryBudget = await shrinkCompactedTurn(activeTurn, replayOrigins, input, retry);
          assertActive();
        }
      }
      const beforeLimit = activeTurn ? heartbeatFiltered.slice(0, start) : heartbeatFiltered;
      limited = limitHistoryTurns(
        beforeLimit,
        getHistoryLimitFromSessionKey(
          attempt.sandboxSessionKey ?? attempt.sessionKey,
          attempt.config,
          {
            accountId: attempt.agentAccountId,
            peerId: attempt.conversationRoutePeerId,
            chatType: attempt.chatType,
          },
        ),
        {
          groupConsecutiveUserTurns:
            transcriptPolicy.validateAnthropicTurns &&
            shouldMergeConsecutiveTurns(attempt.model.api),
        },
      );
      windowedHistory = limited.length < beforeLimit.length;
    }
    if (viewSessionKey && switchViewEligible) {
      const sessionKey = viewSessionKey;
      const viewTarget = cacheReadFork
        ? attempt.sessionForkRequest?.sourceTarget
        : sessionManager.getSessionTarget();
      const held = isIdleSummaryDisabled(attempt.config)
        ? undefined
        : promptCacheKeepWarmState.held.get(
            promptCacheKeepWarmCandidateKey(sessionAgentId, sessionKey),
            viewTarget,
          );
      const foreignHeld =
        held &&
        !held.pendingAppend &&
        (held.route.provider !== attempt.provider || held.route.model !== attempt.modelId) &&
        held.result.firstKeptEntryId
          ? held
          : undefined;
      const readable =
        foreignHeld !== undefined &&
        (await readsForeignIdleSummary(
          foreignHeld,
          sessionManager,
          attempt.abortSignal,
          viewTarget,
        ));
      // A cold return of a large session that its own idle summary cannot compact gets a view.
      const ownHeld =
        held &&
        !held.pendingAppend &&
        held.route.provider === attempt.provider &&
        held.route.model === attempt.modelId
          ? held
          : undefined;
      const awaitsSummary =
        !cacheReadFork &&
        waitForHeldSummary(
          attempt.runId,
          ownHeld !== undefined &&
            Date.now() > ownHeld.expiresAt &&
            (await appliesOwnIdleSummary(ownHeld, sessionManager, attempt.abortSignal, viewTarget)),
        );
      const compaction = attempt.config?.agents?.defaults?.compaction;
      const readsHistory = () => capabilityToolNames.has("sessions_history");
      const automation = attempt.trigger === "cron" || attempt.bootstrapContextRunKind === "cron";
      const idleReturn =
        !cacheReadFork &&
        sessionEntry &&
        // Automations, in a chat's session too, and other sessions only when they can read back
        // what a view omits (leaf subagents cannot); a forked child's history starts with its
        // parent's, so its own request is not the first one.
        (isPromptCacheKeepWarmSessionKey(sessionKey)
          ? !automation || readsHistory()
          : readsHistory() && !sessionEntry.forkSource) &&
        compaction?.idle !== false &&
        compaction?.enabled !== false &&
        !awaitsSummary
          ? {
              minPromptTokens: IDLE_COMPACTION_MIN_PROMPT_TOKENS,
              cacheExpiresAt: sessionEntry.promptCacheExpiresAt,
            }
          : undefined;
      assertActive();
      const checkpoint = () =>
        readable && foreignHeld?.result.firstKeptEntryId
          ? {
              summary: foreignHeld.result.summary,
              firstKeptEntryId: foreignHeld.result.firstKeptEntryId,
              tokensBefore: foreignHeld.result.tokensBefore,
            }
          : undefined;
      let entryIds: Map<unknown, string> | undefined;
      const transcriptMaxBytes = resolveMaxActiveTranscriptBytes(attempt.config);
      const wholeOnSwitch =
        compactionEnabled &&
        attempt.trigger !== "memory" &&
        sendsWholeHistoryOnSwitch(attempt.config);
      const switching =
        wholeOnSwitch && !cacheReadFork ? readModelSwitch(replaySource, route) : undefined;
      if (switching) {
        const selected = resolveSessionModelRef(attempt.config ?? {}, sessionEntry, sessionAgentId);
        const served =
          sessionKey &&
          promptCacheKeepWarmState.served.get(
            promptCacheKeepWarmCandidateKey(sessionAgentId, sessionKey),
          );
        const previous =
          served &&
          served.at >= switching.answeredAt &&
          served.route.provider === switching.previous.provider &&
          served.route.model === switching.previous.model
            ? served.route
            : undefined;
        modelSwitch = {
          ...switching,
          ...(previous ? { previous } : {}),
          previousAvailable:
            previous !== undefined &&
            (previous.authProfileId !== undefined ||
              listProfilesForProvider(
                await ensureAuthProfileStoreAsync(attempt.agentDir, { config: attempt.config }),
                previous.provider,
              ).length === 0) &&
            !hasSessionActiveAutoModelFallback(sessionEntry) &&
            selected?.provider === attempt.provider &&
            selected.model === attempt.modelId,
        };
      }
      // The admitted turn travels apart from the history, but its tool work is route evidence.
      const view = selectSwitchView({
        messages: activeTurn ? [...limited, ...activeTurn] : limited,
        pendingStart: activeTurn
          ? limited.length
          : historyLengthBeforeUser(limited, admission?.idempotencyKey),
        route,
        now: Date.now(),
        cacheLifetimeMs: (history) =>
          resolveReplayCacheLifetimeMs({
            model: attempt.model,
            route: { provider: attempt.provider, model: attempt.modelId },
            history,
            retention: transport.effectivePromptCacheRetention,
            promptCacheTtl: transport.effectiveExtraParams.promptCacheTtl,
          }),
        wholeOnSwitch,
        maxBytes: (bytesPerToken) =>
          resolveHandoffMaxBytes({
            contextTokens: attempt.contextTokenBudget ?? attempt.model.contextWindow,
            config: attempt.config,
            maxActiveTranscriptBytes: transcriptMaxBytes,
            bytesPerToken,
          }),
        transcriptMaxBytes,
        strictMaxBytes: hasConfiguredHandoffCap(attempt.config),
        recorded: replaySource,
        pointer: () => {
          // A prewarm may execute no tool, so its lookup guidance comes from the tools its
          // source's policy builds (deferred ones included), as its source's turns rendered it.
          const lookupTools = cacheReadFork ? replayAllowedToolNames : capabilityToolNames;
          const owner = cacheReadFork
            ? viewTarget?.sessionKey === sessionKey && viewTarget.agentId === sessionAgentId
              ? sourceEntry
              : undefined
            : sessionEntry;
          const goal =
            owner && !automation && attempt.trigger !== "memory"
              ? accountSessionGoalUsage(owner, Date.now())
              : undefined;
          return {
            sessionKey,
            activeGoal: goal?.status === "active" ? goal.objective : undefined,
            historyTool: lookupTools.has("sessions_history"),
            searchTool: lookupTools.has("sessions_search"),
          };
        },
        checkpoint,
        ...(idleReturn ? { idleReturn } : {}),
        entryId: (message) => {
          if (!entryIds) {
            entryIds = new Map();
            for (const entry of sessionManager.getBranch()) {
              if (entry.type === "message") {
                entryIds.set(entry.message, entry.id);
                entryIds.set(replayIdentity(entry.message), entry.id);
              }
            }
          }
          const original =
            replayOrigins.get(Reflect.get(message, TOOL_RESULT_PROJECTION_KEY)) ?? message;
          return entryIds.get(original) ?? entryIds.get(replayIdentity(original));
        },
      });
      const summarizesReturn =
        view?.opensIdle === true &&
        !cacheReadFork &&
        compactionEnabled &&
        !isIdleSummaryDisabled(attempt.config) &&
        readOwedNotesSource(sessionEntry) === undefined &&
        attempt.operation !== "settled-tool-finalization" &&
        attempt.trigger !== "memory" &&
        !activeContextEngine?.info.ownsCompaction &&
        resolveUtilityCheckpointRoute({
          config: attempt.config,
          agentId: sessionAgentId,
          route: {
            provider: attempt.provider,
            model: attempt.modelId,
            authProfileId: attempt.authProfileId,
          },
        }) !== undefined &&
        waitForHeldSummary(attempt.runId, true);
      if (view && !summarizesReturn) {
        limited = activeTurn ? view.messages.slice(0, -activeTurn.length) : view.messages;
        projectedHistory = true;
        handoffRecord = cacheReadFork ? undefined : view.record;
        // No user notice: the view's pointer lets the model read omitted turns itself.
        if (view.switched) {
          log.info(
            `model switch view for ${attempt.provider}/${attempt.modelId}: ${view.omitted} messages omitted`,
          );
        } else if (view.idle) {
          if (!cacheReadFork) {
            declarePromptHistoryRewrite({ ...attempt, reason: "compaction" });
          }
          log.info(
            `idle return view for ${attempt.provider}/${attempt.modelId}: ${view.omitted} messages omitted`,
          );
        }
      }
    }
    input.setup.prepStages.mark("history-window");
    cacheTrace?.recordStage("session:limited", { messages: limited });
    if (limited.length > 0 || prior.length > 0 || isSettledTurnFinalization) {
      activeSession.agent.state.messages = limited;
    }
  }

  const prompt = orphanRepair?.contextEnginePrompt ?? attempt.prompt ?? "";
  const { messages, systemPrompt, ...prepared } = await prepareHarnessContextEnginePrompt({
    registerSystemPromptTransform: input.prepared.systemPrompt.registerSystemPromptTransform,
    ...attempt,
    contextEngine: activeContextEngine,
    agentId: sessionAgentId,
    messages: activeSession.messages,
    activeTurn,
    availableTools: new Set(capabilityToolNames),
    citationsMode: attempt.config?.memory?.citations,
    sandboxed,
    memoryProjectKey: attempt.preparedModelRuntime?.projectKey ?? undefined,
    tokenBudget: retryBudget?.tokenBudget,
    promptBudget: {
      contextTokens:
        retryBudget?.contextTokens ??
        attempt.contextTokenBudget ??
        attempt.model.contextWindow ??
        attempt.model.maxTokens,
      reserveTokens: retryBudget?.reserveTokens ?? settingsManager.getCompactionReserveTokens(),
      systemPrompt: systemPromptText,
      inputTokens:
        activeTurn && !projectsTools && !retryBudget
          ? estimateVariableRequestTokens(activeTurn, "")
          : undefined,
      prompt: activeTurn && attempt.replayCurrentTranscript ? "" : prompt,
    },
    ...(activeContextEngine
      ? {
          abortSignal: input.runAbortController.signal,
          beforePrompt: scheduledNoticePrompt(attempt.runId, input.runAbortController.signal),
          runtimeContext: buildAfterTurnRuntimeContext({
            attempt,
            workspaceDir: effectiveWorkspace,
            cwd: effectiveCwd,
            agentDir: input.agentDir,
            tokenBudget: attempt.contextTokenBudget,
            activeAgentId: sessionAgentId,
            contextEnginePluginId: input.resolveActiveContextEnginePluginId(),
          }),
        }
      : {}),
    contextEngineHostSupport: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
    providerId: attempt.provider,
    transcriptReadFence: admission,
    ...(attempt.prompt !== undefined ? { prompt } : {}),
    repairToolUseResultPairing: transcriptPolicy.repairToolUseResultPairing,
    isOpenAIResponsesApi,
    warn: (message) => log.warn(message),
  });
  input.setup.prepStages.mark("context-engine");
  for (const message of messages) {
    if (
      (message.role === "assistant" || message.role === "user" || message.role === "toolResult") &&
      !isOwnedTranscriptPayload(message)
    ) {
      freezeJsonSnapshot(message);
    }
  }
  activeSession.agent.state.messages = messages;
  if (systemPrompt !== systemPromptText) {
    setSystemPrompt(systemPrompt);
  }
  return {
    ...prepared,
    ...(explicitChatFork ? { explicitChatFork: true as const } : {}),
    ...(projectedHistory ? { projectedHistory: true as const } : {}),
    ...(windowedHistory ? { windowedHistory: true as const } : {}),
    ...(handoffRecord ? { handoffRecord } : {}),
    ...(modelSwitch ? { modelSwitch } : {}),
  };
}
