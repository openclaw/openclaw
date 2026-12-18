import type { Usage } from "@openclaw/llm-core";
import { compactionSummaryMaxTokens } from "../../../../packages/agent-core/src/harness/compaction/summary-checkpoint-prompt.js";
import { filterHeartbeatTranscriptArtifacts } from "../../../auto-reply/heartbeat-filter.js";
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
import { freezeJsonSnapshot } from "../../../shared/immutable-data.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { shouldMergeConsecutiveTurns } from "../../embedded-agent-helpers/turns.js";
import { prepareHarnessContextEnginePrompt } from "../../harness/context-engine-lifecycle.js";
import {
  type ContextHandoffRecord,
  type HandoffCheckpoint,
  mayUseSwitchView,
  resolveHandoffMaxBytes,
  planSwitchView,
} from "../../harness/context-handoff.js";
import { resolveSwitchCompactionCheckpoint } from "../../harness/switch-compaction.js";
import { historyLengthBeforeUser } from "../../internal-runtime-context.js";
import { isLocalBaseUrl } from "../../model-catalog-route.js";
import {
  appliesOwnIdleSummary,
  IDLE_COMPACTION_MIN_PROMPT_TOKENS,
  isIdleSummaryDisabled,
  readsForeignIdleSummary,
} from "../../prompt-cache-idle-compaction.js";
import { restoreHeldIdleSummary } from "../../prompt-cache-idle-summary-store.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentMessage } from "../../runtime/index.js";
import { estimateVariableRequestTokens } from "../../sessions/context-token-pressure.js";
import { sessionManagerInheritedMessages } from "../../sessions/session-manager-current-turn.js";
import { recordSessionModelUsage } from "../../sessions/session-model-usage.js";
import { createSessionStreamFn } from "../../sessions/session-stream.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../../usage.js";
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
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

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
    agentSession: { activeSession, settingsManager, setActiveSessionSystemPrompt },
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
  let activeTurn: typeof activeSession.messages | undefined;
  let explicitChatFork = false;
  // The request carries a switch view, not the branch a compaction cut replaces.
  let projectedHistory = false;
  // The switch view this request opens its route's run with, which its replies record.
  let handoffRecord: ContextHandoffRecord | undefined;
  let switchCompactionUsages: Usage[] | undefined;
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
    const storePath = resolveSessionStorePathCore(attempt.config?.session?.store, {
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
    const replaySource =
      isSettledTurnFinalization && attempt.settledTurnFinalizationMessages
        ? boundSettledFinalizationMessages(attempt)
        : inherited
          ? projectCopiedForkMessages(activeSession.messages, inherited)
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
        const entries = await readSessionEntrySummariesInWorker({
          agentId: sessionAgentId,
          storePath,
          spawnedBy: sessionEntry.sessionId,
          fields: ["spawnedBy", "subagentRole"],
        });
        assertActive();
        const subagents = entries.flatMap(({ entry }) =>
          entry.spawnedBy === sessionEntry.sessionId
            ? [{ sessionId: entry.sessionId, role: entry.subagentRole, lastStatus: entry.status }]
            : [],
        );
        const hasSubagents = subagents.length > 0;
        validated.push({
          role: "user",
          content: [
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
          ].join("\n"),
          timestamp: Date.now(),
        });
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
    // A prewarm rebuilds the same view under its source session, so it sends the prefix the
    // session's own turns cached. Other forks, including an idle summary, read the history whole.
    const cacheReadFork = attempt.sessionForkRequest?.cachePrewarm === true;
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
    const switchViewEligible =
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
          (attempt.resumeAfterEngineCompaction ||
            (switchViewEligible && mayUseSwitchView(heartbeatFiltered, route, replaySource)))
          ? admission?.idempotencyKey
          : undefined,
      );
      if (start < heartbeatFiltered.length) {
        activeTurn = heartbeatFiltered.slice(start);
      }
      limited = limitHistoryTurns(
        activeTurn ? heartbeatFiltered.slice(0, start) : heartbeatFiltered,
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
      const compaction = attempt.config?.agents?.defaults?.compaction;
      const idleReturn =
        !cacheReadFork &&
        sessionEntry &&
        isPromptCacheKeepWarmSessionKey(sessionKey) &&
        compaction?.idle !== false &&
        compaction?.enabled !== false &&
        !(
          ownHeld &&
          (await appliesOwnIdleSummary(ownHeld, sessionManager, attempt.abortSignal, viewTarget))
        )
          ? {
              minPromptTokens: IDLE_COMPACTION_MIN_PROMPT_TOKENS,
              cacheExpiresAt: sessionEntry.promptCacheExpiresAt,
            }
          : undefined;
      assertActive();
      const transcriptMaxBytes = resolveMaxActiveTranscriptBytes(attempt.config);
      const destinationContextTokens = attempt.contextTokenBudget ?? attempt.model.contextWindow;
      const handoffMaxBytes = resolveHandoffMaxBytes({
        contextTokens: destinationContextTokens,
        config: attempt.config,
        maxActiveTranscriptBytes: transcriptMaxBytes,
      });
      const switchMessages = activeTurn ? [...limited, ...activeTurn] : limited;
      const pendingStart = activeTurn
        ? limited.length
        : historyLengthBeforeUser(limited, admission?.idempotencyKey);
      let entryIds: Map<unknown, string> | undefined;
      let entries: ReturnType<typeof sessionManager.getBranch> | undefined;
      const getEntries = () => (entries ??= sessionManager.getBranch());
      const entryId = (message: AgentMessage) => {
        if (!entryIds) {
          entryIds = new Map();
          for (const entry of getEntries()) {
            if (entry.type === "message") {
              entryIds.set(entry.message, entry.id);
              entryIds.set(replayIdentity(entry.message), entry.id);
            }
          }
        }
        const original =
          replayOrigins.get(Reflect.get(message, TOOL_RESULT_PROJECTION_KEY)) ?? message;
        return entryIds.get(original) ?? entryIds.get(replayIdentity(original));
      };
      // The admitted turn travels apart from the history, but its tool work is route evidence.
      const lookupTools = cacheReadFork ? replayAllowedToolNames : capabilityToolNames;
      const plan = planSwitchView({
        messages: switchMessages,
        pendingStart,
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
        maxBytes: handoffMaxBytes,
        transcriptMaxBytes,
        recorded: replaySource,
        pointer: () => ({
          sessionKey,
          historyTool: lookupTools.has("sessions_history"),
          searchTool: lookupTools.has("sessions_search"),
        }),
        ...(idleReturn ? { idleReturn } : {}),
        entryId,
      });
      let checkpoint: HandoffCheckpoint | undefined =
        readable && foreignHeld?.result.firstKeptEntryId
          ? { ...foreignHeld.result, firstKeptEntryId: foreignHeld.result.firstKeptEntryId }
          : undefined;
      if (
        plan?.previousModel &&
        !checkpoint &&
        destinationContextTokens &&
        typeof sessionManager.getBranch === "function"
      ) {
        const history = switchMessages.slice(0, plan.historyEnd);
        const allowed = new Map(history.map((message) => [entryId(message), message]));
        const branch = getEntries().flatMap((entry) => {
          if (entry.type !== "message") {
            return [];
          }
          const message = allowed.get(entry.id);
          return message ? [{ ...entry, message }] : [];
        });
        const billed: Record<string, unknown>[] = [];
        const authority = readRunOperatorAuthority(attempt);
        const signals = [
          input.runAbortController?.signal,
          attempt.abortSignal,
          authority?.signal,
        ].filter((signal): signal is AbortSignal => Boolean(signal));
        const signal = AbortSignal.any(signals);
        try {
          checkpoint = await resolveSwitchCompactionCheckpoint({
            sessionKey,
            sourceRoute: plan.previousModel,
            cacheOnly: cacheReadFork || !plan.switched || plan.historyEnd !== pendingStart,
            branch,
            previousSummary:
              history[0]?.role === "compactionSummary" ? history[0].summary : undefined,
            destinationModel: attempt.model,
            destinationContextTokens,
            handoffMaxBytes,
            config: attempt.config,
            settingsManager,
            operatorAuthority: authority,
            assertActive,
            signal,
            resolveTarget: async (candidate) => {
              const registry = attempt.modelRegistry;
              const destination = candidate.role === "destination";
              const model = destination
                ? attempt.model
                : registry?.find(candidate.provider, candidate.modelId);
              if (!model) {
                return undefined;
              }
              const streamFn = destination
                ? activeSession.agent.streamFn
                : registry &&
                  createSessionStreamFn(registry, settingsManager, undefined, assertActive);
              if (!streamFn) {
                return undefined;
              }
              return {
                model,
                streamFn,
                options: {
                  maxTokens: compactionSummaryMaxTokens(
                    model,
                    settingsManager.getCompactionSettings().reserveTokens,
                  ),
                },
                contextWindow: destination ? destinationContextTokens : model.contextWindow,
              };
            },
            recordAttempt: (receipt) => {
              billed.push(receipt);
              if (!recordSessionModelUsage(sessionManager, receipt.usage)) {
                (switchCompactionUsages ??= []).push(receipt.usage);
              }
            },
            convertToLlm: (messages) => activeSession.agent.convertToLlm(messages),
            systemPrompt: systemPromptText,
            tools: activeSession.agent.state.tools,
            toolNames: lookupTools,
          });
        } finally {
          for (const receipt of billed) {
            await sessionManager
              .appendCustomEntryAsync(COMPACTION_ATTEMPT_CUSTOM_TYPE, receipt)
              .catch(() => log.warn("Switch compaction usage was not recorded"));
          }
        }
        assertActive();
      }
      const view = plan?.render(checkpoint);
      if (view) {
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
    beforePrompt: scheduledNoticePrompt(attempt.runId),
    contextEngine: activeContextEngine,
    agentId: sessionAgentId,
    messages: activeSession.messages,
    activeTurn,
    availableTools: new Set(capabilityToolNames),
    citationsMode: attempt.config?.memory?.citations,
    sandboxed,
    memoryProjectKey: attempt.preparedModelRuntime?.projectKey ?? undefined,
    promptBudget: {
      contextTokens:
        attempt.contextTokenBudget ?? attempt.model.contextWindow ?? attempt.model.maxTokens,
      reserveTokens: settingsManager.getCompactionReserveTokens(),
      systemPrompt: systemPromptText,
      inputTokens:
        activeTurn &&
        !(
          activeContextEngine?.info.ownsCompaction &&
          activeContextEngine.info.activeTurnProjection === "tool-results"
        )
          ? estimateVariableRequestTokens(activeTurn, "")
          : undefined,
      prompt: activeTurn && attempt.replayCurrentTranscript ? "" : prompt,
    },
    ...(activeContextEngine
      ? {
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
    ...(handoffRecord ? { handoffRecord } : {}),
    ...(switchCompactionUsages ? { switchCompactionUsages } : {}),
  };
}
