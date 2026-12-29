import { rejectedModelRequestError } from "@openclaw/ai/internal/model-request-body";
import { projectProviderError } from "@openclaw/ai/internal/shared";
import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import {
  captureOwnedTranscriptWriteAssertion,
  withOwnedSessionTranscriptWriterFence,
} from "../../config/sessions/transcript-write-context.js";
import type { ContextEngineSessionTarget } from "../../context-engine/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  closeDiagnosticEmbeddedRunOwner,
  type DiagnosticEmbeddedRunOwner,
} from "../../logging/diagnostic-run-activity.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import { captureApiRejection } from "../../shared/assistant-error-format.js";
import { persistAccessProgramFallbackNotice } from "../access-program-notice.js";
import { createPreparedEmbeddedAgentSettingsManager } from "../agent-project-settings.js";
import { toToolDefinitions } from "../agent-tool-definition-adapter.js";
import { resolveThinkingRetry } from "../embedded-agent-helpers/thinking.js";
import { supportsModelTools } from "../model-tool-support.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../prompt-cache-keep-warm-candidates.js";
import { registerProviderStreamForModel } from "../provider-stream.js";
import { resolveAgentRunSessionTarget } from "../run-session-target.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import {
  agentSessionAutomaticCompaction,
  agentSessionSetContextReplacementHook,
  recordBilledReplies,
  type BilledReply,
} from "../sessions/agent-session-compaction.js";
import type { AgentSession } from "../sessions/agent-session.js";
import { CheckpointSummaryError } from "../sessions/compaction/checkpoint.js";
import { estimateTokens } from "../sessions/compaction/compaction.js";
import { getModelRegistryRuntime } from "../sessions/model-registry-runtime.js";
import { DefaultResourceLoader } from "../sessions/resource-loader.js";
import { createAgentSession } from "../sessions/sdk.js";
import { sessionManagerReadTranscriptBranch } from "../sessions/session-manager-view-types.js";
import { SessionManager } from "../sessions/session-manager.js";
import { setSessionModelUsageSink } from "../sessions/session-model-usage.js";
import { isBilledUsage, normalizeUsage, type UsageLike } from "../usage.js";
import { resolveCompactionFailure } from "./compact-reasons.js";
import {
  estimateTokensAfterCompaction,
  runCompactionHooks,
  runPostCompactionSideEffects,
} from "./compaction-hooks.js";
import {
  compactWithSafetyTimeout,
  resolveCompactionTimeoutMs,
} from "./compaction-safety-timeout.js";
import {
  prepareCompactionSessionStream,
  startCompactionDiagnosticStream,
} from "./compaction-session-agent.js";
import { prepareCompactionSessionReplay } from "./compaction-session-replay.js";
import { buildEmbeddedExtensionFactories } from "./extensions.js";
import { log } from "./logger.js";
import type { PreparedCompactionRuntime } from "./prepared-compaction-runtime.js";
import { declarePromptHistoryRewrite } from "./prompt-cache-observability.js";
import { readCompactionAccountingRecorder } from "./run/compaction-accounting-bridge.js";
import { resolveEmbeddedSessionContextLimits } from "./run/session-context-limits.js";
import { readSessionSentTools } from "./session-prompt-state.js";
import { collectRegisteredToolNames, toSessionToolAllowlist } from "./tool-name-allowlist.js";
import { prepareEmbeddedThinking } from "./utils.js";
import { flushPendingToolResultsAfterIdle } from "./wait-for-idle-before-flush.js";

type TakeSummaryParams = Parameters<
  typeof import("../prompt-cache-keep-warm.js").takeCompactionSummary
>[0];

async function takePreparedSummary(
  params: Omit<TakeSummaryParams, "write">,
  write: false | { authProfileId: string | undefined; openForUsage: () => Promise<SessionManager> },
) {
  const billed: BilledReply[] = [];
  try {
    const { takeCompactionSummary } = await import("../prompt-cache-keep-warm.js");
    return await runWithoutOwnedSessionTranscriptWrites(() =>
      takeCompactionSummary({
        ...params,
        ...(write
          ? {
              write: {
                authProfileId: write.authProfileId,
                onUsage: (usage) => {
                  if (isBilledUsage(usage)) {
                    billed.push({ usage, ...params.route, timestamp: Date.now() });
                  }
                },
              },
            }
          : {}),
      }),
    );
  } catch (error) {
    params.signal.throwIfAborted();
    log.warn(`[compaction] no prepared summary: ${formatErrorMessage(error)}`);
    return undefined;
  } finally {
    if (write && billed.length > 0) {
      try {
        await runWithoutOwnedSessionTranscriptWrites(async () =>
          recordBilledReplies(await write.openForUsage(), billed),
        );
      } catch (error) {
        log.warn(`[compaction] summary usage was not recorded: ${formatErrorMessage(error)}`);
      }
    }
  }
}

export async function executePreparedCompactionSession(runtime: PreparedCompactionRuntime) {
  const {
    params,
    diagId,
    trigger,
    runId,
    agentDir,
    provider,
    modelId,
    fail,
    modelRegistry,
    sandboxSessionKey,
    sandbox,
    effectiveWorkspace,
    effectiveCwd,
    contextTokenBudget,
    effectiveModel,
    runtimePlan,
    runtimePlanModelContext,
    effectiveTools,
    capabilityToolNames,
    buildSystemPromptText,
    resolvedMessageProvider,
    sessionAgentId,
  } = runtime;
  const { policy, initial } = runtime.thinking;
  const attemptedThinking = new Set<ThinkLevel>();
  type RequestFailure = CheckpointSummaryError["requestFailures"][number];
  const rejected = new Map<string, [RequestFailure, ...RequestFailure[]]>();
  const resolveRetry = (request: RequestFailure) =>
    resolveThinkingRetry({
      ...request,
      model: effectiveModel,
      attempted: attemptedThinking,
      canRetry: policy.canRetry,
      retryOnLevel: policy.retryOnLevel,
    });
  let thinking = initial;
  let compactionSessionManager: unknown = null;

  try {
    const compactionTimeoutMs = resolveCompactionTimeoutMs(params.config);
    const accountingRecorder = readCompactionAccountingRecorder(params.contextEngineRuntimeContext);
    const memoryTranscript = accountingRecorder?.memoryTranscript;
    const sessionTarget =
      memoryTranscript?.sessionTarget ??
      accountingRecorder?.preparedSession?.sessionTarget ??
      (await resolveAgentRunSessionTarget({
        agentId: sessionAgentId,
        config: params.config,
        missingSessionKey: "resolve-existing",
        sessionFile: params.sessionFile,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        sessionTarget: params.sessionTarget,
      }));
    const recordCompaction =
      accountingRecorder?.recordCompaction ??
      (() => declarePromptHistoryRewrite({ ...sessionTarget, reason: "compaction" }));
    const assertActive =
      memoryTranscript?.assertActive ?? captureOwnedTranscriptWriteAssertion(sessionTarget);
    assertActive();
    const summaryOwner = { ...sessionTarget, agentId: sessionTarget.agentId ?? sessionAgentId };
    const sessionLimits = resolveEmbeddedSessionContextLimits({ contextTokenBudget });
    // What a summary cost is recorded after a stop too, as long as this run still owns the chat.
    const usageTarget = withOwnedSessionTranscriptWriterFence(sessionTarget);
    // A custom instruction needs its own summary, and a repeated overflow a smaller one.
    let prepared =
      params.customInstructions || memoryTranscript || accountingRecorder?.minimumTail
        ? undefined
        : await takePreparedSummary(
            {
              candidate: summaryOwner,
              route: { provider, model: modelId },
              signal: params.abortSignal ?? new AbortController().signal,
              timeoutMs: compactionTimeoutMs,
              onProgress: () => params.compactionTimeoutReset?.(),
            },
            trigger === "manual" && {
              // The profile that the compaction resolved, which can differ from the requested one.
              authProfileId: params.authProfileId ? runtime.apiKeyInfo.profileId : undefined,
              openForUsage: () => SessionManager.openAsync(usageTarget, undefined, sessionLimits),
            },
          );
    assertActive();
    const transcriptPolicy = runtimePlan.transcript.resolvePolicy(runtimePlanModelContext);
    const settingsManager = createPreparedEmbeddedAgentSettingsManager({
      agentId: sessionAgentId,
      sessionId: params.sessionId,
      cwd: effectiveCwd,
      agentDir,
      cfg: params.config,
      pluginMetadataSnapshot: getCurrentPluginMetadataSnapshot({
        config: params.config,
        env: process.env,
        workspaceDir: effectiveWorkspace,
      }),
      contextTokenBudget,
    });
    const providerStreamFn = registerProviderStreamForModel({
      model: effectiveModel,
      cfg: params.config,
      agentDir,
      workspaceDir: effectiveWorkspace,
      apiRegistry: getModelRegistryRuntime(modelRegistry).apiRegistry,
    });
    // Rebuilding a replaced prompt would reintroduce excluded workspace files.
    const initialSystemPromptText =
      accountingRecorder?.readOverflowSystemPrompt?.(
        effectiveModel,
        runtime.apiKeyInfo.profileId,
      ) ?? (await buildSystemPromptText());
    const sessionManager = guardSessionManager(
      memoryTranscript?.sessionManager ??
        (await SessionManager.openAsync(
          sessionTarget,
          undefined,
          sessionLimits,
          params.abortSignal,
        )),
      {
        agentId: sessionAgentId,
        runId: params.runId,
        sessionKey: params.sessionKey,
        config: params.config,
        contextWindowTokens: contextTokenBudget,
        allowSyntheticToolResults: transcriptPolicy.allowSyntheticToolResults,
        missingToolResultText: isOpenAIResponsesApi(effectiveModel.api) ? "aborted" : undefined,
        withCompactionPersistenceAsync:
          params.seedCompaction ?? accountingRecorder?.withCompactionPersistenceAsync,
      },
    );
    assertActive();
    compactionSessionManager = sessionManager;
    const recordUsage = accountingRecorder?.recordUsage
      ? (usage: UsageLike) => {
          const normalized = normalizeUsage(usage);
          if (normalized) {
            accountingRecorder.recordUsage?.(normalized);
          }
        }
      : undefined;
    if (recordUsage) {
      setSessionModelUsageSink(compactionSessionManager, recordUsage);
    }
    const extensionFactories = buildEmbeddedExtensionFactories({
      sessionManager,
      agentId: sessionAgentId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey ?? sandboxSessionKey,
      runId,
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: effectiveCwd,
      agentDir,
      extensionFactories,
    });
    await resourceLoader.reload();
    // A failed primary can persist a prefix before the fallback records a model change.
    const sentTools = supportsModelTools(effectiveModel)
      ? readSessionSentTools(sessionManager[sessionManagerReadTranscriptBranch](), {
          provider,
          modelId,
          model: effectiveModel,
        })
      : [];
    const customTools = toToolDefinitions(
      sentTools ?? effectiveTools,
      {
        agentId: sessionAgentId,
        config: params.config,
        cwd: effectiveCwd,
        sessionKey: sandboxSessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        channelId: params.currentChannelId,
      },
      undefined,
    );

    while (true) {
      attemptedThinking.add(thinking.providerThinkingLevel ?? "off");
      const rejectedCompactionRequests = new Map<string, Error>();
      // Two cold attempts can reject the same bytes with different offers.
      // Replay the first still usable offer, or the original failure if spent.
      for (const [key, failures] of rejected) {
        const offer = failures.find((request) => resolveRetry(request)?.level) ?? failures[0];
        rejectedCompactionRequests.set(key, rejectedModelRequestError(offer.message, offer));
      }
      const systemPromptText = initialSystemPromptText;
      const sessionToolAllowlist = toSessionToolAllowlist(collectRegisteredToolNames(customTools));
      let session: AgentSession | undefined;
      let diagnosticOwner: DiagnosticEmbeddedRunOwner | undefined;
      let resetCompactionTimeout: (() => void) | undefined;
      const refreshCompactionWatchdogs = () => {
        diagnosticOwner?.watchdogAttempt?.setExecutionDeadline(
          Date.now() + compactionTimeoutMs + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS,
        );
        resetCompactionTimeout?.();
        params.compactionTimeoutReset?.();
      };
      try {
        ({ session } = await createAgentSession({
          systemPrompt: systemPromptText,
          cwd: effectiveCwd,
          modelRegistry,
          model: effectiveModel,
          thinkingLevel: thinking.agentCoreThinkingLevel,
          rejectedCompactionRequests,
          tools: sessionToolAllowlist,
          customTools,
          sessionManager,
          settingsManager,
          resourceLoader,
          callableToolNames: capabilityToolNames,
          preserveSignedThinkingBeforeCompaction:
            transcriptPolicy.preserveSignedThinkingBeforeCompaction,
        }));
        session[agentSessionSetContextReplacementHook](
          (tokensAfter, tokensBefore, details) =>
            recordCompaction({
              tokensBefore,
              tokensAfter,
              details,
            }),
          assertActive,
        );
        // Keep registered tools available to recovery hooks. A cold summary with
        // no matching prefix must not spend its history budget on the deferred registry.
        if (sentTools === undefined) {
          session.setActiveToolsByName([]);
        }
        session.setBaseSystemPrompt(systemPromptText.trim());
        const {
          session: streamSession,
          streamFn,
          cyberAccessProgramFallback,
        } = await prepareCompactionSessionStream(
          runtime,
          settingsManager,
          assertActive,
          thinking.providerThinkingLevel,
          providerStreamFn,
          session,
        );
        const diagnostics = startCompactionDiagnosticStream(
          runtime,
          streamFn,
          compactionTimeoutMs,
          refreshCompactionWatchdogs,
          session?.agent.transport,
          settingsManager.getProviderRetrySettings().timeoutMs,
        );
        diagnosticOwner = diagnostics.owner;
        streamSession.agent.streamFn = diagnostics.streamFn;

        const { hasRealConversation, beforeHookMetrics } = await prepareCompactionSessionReplay({
          runtime,
          session,
          sessionManager,
          policy: transcriptPolicy,
        });
        const hookRunner = accountingRecorder?.hostOwnsCompactionLifecycle
          ? null
          : getGlobalHookRunner();
        const observedTokenCount = floorPositiveFiniteNumber(params.currentTokenCount);
        const hookSessionKey = sessionTarget.sessionKey;
        const hookContext = () => ({
          hookRunner,
          abortSignal: params.abortSignal,
          sessionId: params.sessionId,
          sessionKey: hookSessionKey,
          sessionAgentId,
          workspaceDir: effectiveWorkspace,
          messageProvider: resolvedMessageProvider,
          assertActive,
          onHookMessages: params.onCompactionHookMessages,
        });
        const activeSessionFile = memoryTranscript
          ? params.sessionFile
          : formatSqliteSessionFileMarker({
              ...sessionTarget,
              sessionId: params.sessionId,
            });
        const completeSkippedCompaction = async (reason: string) => {
          await runCompactionHooks({
            ...hookContext(),
            phase: "after",
            messageCountAfter: beforeHookMetrics.messageCountBefore,
            tokensAfter: beforeHookMetrics.tokenCountBefore,
            compactedCount: 0,
            compactionOutcome: "skipped",
            sessionFile: activeSessionFile,
          });
          return { ok: true, compacted: false, reason };
        };
        if (!accountingRecorder?.primaryFailure) {
          await runCompactionHooks({
            ...hookContext(),
            phase: "before",
            metrics: beforeHookMetrics,
            sessionFile: activeSessionFile,
          });
        }
        const { messageCountOriginal, tokenCountBefore: limitedTranscriptTokensBefore } =
          beforeHookMetrics;

        if (!hasRealConversation) {
          log.info(
            `[compaction] skipping — no real conversation messages (sessionKey=${params.sessionKey ?? params.sessionId})`,
          );
          return await completeSkippedCompaction("no real conversation messages");
        }

        refreshCompactionWatchdogs();
        const activeSession = session;
        let clientResult: Awaited<ReturnType<AgentSession["compact"]>>;
        try {
          refreshCompactionWatchdogs();
          const outcome = await compactWithSafetyTimeout(
            async (_signal, resetTimeout) => {
              resetCompactionTimeout = resetTimeout;
              if (trigger === "manual" && !prepared) {
                return {
                  status: "completed" as const,
                  result: await activeSession.compact(params.customInstructions),
                };
              }
              const precomputed = prepared;
              prepared = undefined;
              const work = await activeSession[agentSessionAutomaticCompaction](
                params.customInstructions,
                accountingRecorder?.pendingRequestState ??
                  (trigger === "overflow" ? ("unresolved" as const) : undefined),
                {
                  itemId: diagId,
                  requestBudget: accountingRecorder?.requestBudget,
                  requestFromEntryId: accountingRecorder?.requestFromEntryId,
                  pendingUserEntryId: accountingRecorder?.pendingUserEntryId,
                  ...(accountingRecorder?.minimumTail ? { minimumTail: true } : {}),
                  ...(precomputed ? { precomputed } : {}),
                },
              );
              if (precomputed && work.status === "completed") {
                const { agentId, sessionKey } = summaryOwner;
                promptCacheKeepWarmState.held.discard(
                  promptCacheKeepWarmCandidateKey(agentId, sessionKey),
                  precomputed,
                );
              }
              return work;
            },
            compactionTimeoutMs,
            {
              abortSignal: params.abortSignal,
              onCancel: () => activeSession.abortCompaction(),
              ...(params.compactionDeadlineAt !== undefined
                ? { deadlineAt: params.compactionDeadlineAt }
                : {}),
            },
          );
          if (outcome.status === "skipped") {
            assertActive();
            return await completeSkippedCompaction(outcome.reason);
          }
          clientResult = outcome.result;
        } finally {
          resetCompactionTimeout = undefined;
        }
        refreshCompactionWatchdogs();
        const tokensBefore = clientResult.tokensBefore;
        const tokensAfter = estimateTokensAfterCompaction({
          messagesAfter: session.messages,
          estimateTokensFn: estimateTokens,
          observedTokenCount,
          fullSessionTokensBefore: limitedTranscriptTokensBefore ?? 0,
          requestBudget: accountingRecorder?.requestBudget,
        });
        const messageCountAfter = session.messages.length;
        const compactedCount = Math.max(0, messageCountOriginal - messageCountAfter);
        if (!memoryTranscript && !accountingRecorder?.hostOwnsCompactionLifecycle) {
          await runPostCompactionSideEffects({
            config: params.config,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            agentId: sessionAgentId,
            memoryAudience: params.memoryAudience,
            sandboxed: sandbox?.enabled === true,
            sessionFile: activeSessionFile,
            assertActive,
          });
        }
        await runCompactionHooks({
          ...hookContext(),
          phase: "after",
          messageCountAfter,
          tokensAfter,
          compactedCount,
          sessionFile: activeSessionFile,
          summaryLength: clientResult.summary.length,
          tokensBefore,
          firstKeptEntryId: clientResult.firstKeptEntryId,
        });
        const resultSessionTarget: ContextEngineSessionTarget = {
          agentId: sessionTarget.agentId,
          sessionId: sessionTarget.sessionId,
          sessionKey: sessionTarget.sessionKey,
          storePath: sessionTarget.storePath,
        };
        if (params.sessionTarget?.threadId !== undefined) {
          resultSessionTarget.threadId = params.sessionTarget.threadId;
        }
        const accessFallback = cyberAccessProgramFallback;
        if (accessFallback) {
          await persistAccessProgramFallbackNotice({
            scope: sessionTarget,
            fallback: accessFallback,
            noticeKey: `runtime:${provider}/${modelId}`,
            assertCurrent: assertActive,
          });
        }
        return {
          ok: true,
          compacted: true,
          result: {
            sessionTarget: resultSessionTarget,
            summary: clientResult.summary,
            firstKeptEntryId: clientResult.firstKeptEntryId,
            tokensBefore: observedTokenCount ?? clientResult.tokensBefore,
            tokensAfter,
            details: clientResult.details,
          },
        };
      } catch (err) {
        const failure = resolveCompactionFailure({ error: err, abortSignal: params.abortSignal });
        assertActive();
        const requests: CheckpointSummaryError["requestFailures"] =
          failure.error instanceof CheckpointSummaryError
            ? failure.error.requestFailures
            : [
                captureApiRejection(
                  formatErrorMessage(failure.error),
                  failure.error,
                  projectProviderError(failure.error),
                ),
              ];
        let fallbackThinking: ThinkLevel | undefined;
        for (const request of requests) {
          if (request.aborted) {
            continue;
          }
          const rejection = resolveRetry(request);
          if (!rejection) {
            continue;
          }
          // Select one next level, but remember every actual rejection.
          // Suppressed attempts have no request key and never grow the list.
          fallbackThinking ??= rejection.level;
          if (request.requestKey) {
            const prior = rejected.get(request.requestKey);
            if (prior) {
              prior.push(request);
            } else {
              rejected.set(request.requestKey, [request]);
            }
          }
        }
        if (fallbackThinking) {
          log.warn(
            `[compaction] request rejected for ${provider}/${modelId}; retrying with ${fallbackThinking}`,
          );
          thinking = prepareEmbeddedThinking(fallbackThinking, policy.providerLevel);
          refreshCompactionWatchdogs();
          continue;
        }
        throw err;
      } finally {
        if (diagnosticOwner) {
          closeDiagnosticEmbeddedRunOwner(diagnosticOwner);
        }
        try {
          await flushPendingToolResultsAfterIdle({
            agent: session?.agent,
            sessionManager,
            abortSignal: params.abortSignal,
          });
        } catch {}
        try {
          session?.dispose();
        } catch {}
      }
    }
  } catch (err) {
    const failure = resolveCompactionFailure({ error: err, abortSignal: params.abortSignal });
    return fail(failure.reason, failure.error);
  } finally {
    setSessionModelUsageSink(compactionSessionManager, null);
  }
}
