import { acquireCronRootTranscriptLease } from "../config/sessions/transcript-lease.js";
import { readClaudeCliFallbackSeed } from "../gateway/cli-session-history.claude.js";
import { isAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../infra/agent-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import { runWithTurnObjectCensus } from "../infra/turn-object-census.js";
import type { ImageContent, Usage } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../plugins/hook-agent-context.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { chatRef } from "../sessions/chat-ref.js";
import { isHostGeneratedInputProvenance } from "../sessions/input-provenance.js";
import { extractAssistantTranscriptSourceText } from "../shared/chat-message-content.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { sanitizeAssistantVisibleTextWithProfile } from "../shared/text/assistant-visible-text.js";
import { sleep } from "../utils/sleep.js";
import {
  hasAcceptedSessionSpawn,
  hasCompletionMessageSessionSpawn,
} from "./accepted-session-spawn.js";
import {
  assertRunModelAllowed,
  bindOperatorModelExecution,
  readRunOperatorAuthority,
} from "./admitted-run-context.js";
import type { CliNativeToolResultCheckpoint, CliOutput } from "./cli-output-contracts.js";
import { isClaudeForegroundAgentToolName } from "./cli-output-records.js";
import { hasCliRawToolProtocol } from "./cli-output-stream-output.js";
import { resolveCliAssistantRows } from "./cli-runner/assistant-rows.js";
import { runCliBeforeAgentReply } from "./cli-runner/before-agent-reply.js";
import { readClaudeChildUsage } from "./cli-runner/claude-child-usage.js";
import {
  acceptsCliLiveSession,
  assertCliLiveSessionCapacity,
} from "./cli-runner/cli-live-session-registry.js";
import {
  resolveCliSessionId,
  runCliRecovery,
  type CliRecoveryOptions,
} from "./cli-runner/cli-run-recovery.js";
import {
  buildBlockedCliRunResult,
  buildCliDeliveredFailure,
  buildCliReseedReceipt,
  buildCliRunResult,
  buildCliSessionBinding,
  formatCliTerminalInterruption,
  isClaudeCliBackend,
  settleCliPreparationError,
} from "./cli-runner/cli-run-settlement.js";
import {
  buildCliAssistantTranscriptUsage,
  buildCliHookAssistantMessage,
  buildCliHookUserMessage,
  collectCliNativeReplies,
  finalizeCliContextEngineTurn,
  persistApprovedCliUserTurnTranscript,
  persistCliAssistantTranscript,
  persistCliRunBlock,
  resolveCliAssistantStopReason,
  runCliAgentEndHook,
} from "./cli-runner/cli-run-transcript.js";
import { startCliContextEngineTurn } from "./cli-runner/context-engine-turn.js";
import {
  attachCliMessagingDeliveryEvidence,
  getCliMessagingDeliveryEvidence,
} from "./cli-runner/delivery-evidence.js";
import { resolveCliChildEnv } from "./cli-runner/execution-env.js";
import {
  createCliFailoverError,
  readCliStreamRefusalOutput,
  readStoppedCliToolSession,
  resolveCliRunError,
} from "./cli-runner/exit-error.js";
import {
  isBundledClaudeCliBackend,
  loadCliPromptImagesOrDegrade,
  selectCliForkImages,
} from "./cli-runner/helpers.js";
import { cliBackendLog } from "./cli-runner/log.js";
import { createCliRunModelRequestGate } from "./cli-runner/model-request-hook.js";
import type { ClaudeCliRunDiagnosticLifecycle } from "./cli-runner/run-diagnostics.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";
import { prepareCliRunTerminalReply } from "./cli-runner/terminal-reply.js";
import { settlePreparedCliRunWithTrajectory } from "./cli-runner/trajectory.js";
import { runWithCliTurn, startCliPromptHook } from "./cli-runner/turn-admission.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./cli-runner/types.js";
import {
  claudeCliSessionTranscriptHasContent,
  claudeCliSessionTranscriptHasOrphanedToolUse,
} from "./command/attempt-execution.helpers.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "./embedded-agent-runner.js";
import {
  hasVisibleOutboundDeliveryEvidence,
  resolveSourceReplyDelivery,
} from "./embedded-agent-runner/delivery-evidence.js";
import { findCliTimeoutError, recordModelFallbackStop } from "./failover-error.js";
import { runBeforeAgentRunGate } from "./harness/before-agent-run.js";
import { buildAgentHookContext, type AgentHarnessHookContext } from "./harness/hook-context.js";
import { buildAgentHookConversationMessages } from "./harness/hook-history.js";
import {
  runAgentHarnessLlmInputHook,
  runAgentHarnessLlmOutputHook,
} from "./harness/lifecycle-hook-helpers.js";
import { assertParticipationRuntime } from "./participation-ceiling.js";
import { isRequiredReplyExpectation, resolveReplyExpectation } from "./reply-completion.js";
import { resolveRunCensusTrigger } from "./run-census-trigger.js";
import { isAgentRunDirectAbortReason, isAgentRunRestartAbortReason } from "./run-termination.js";
import { resolveEffectiveSessionReadOnly } from "./session-permission-exec-mode.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
import { USAGE_COST_COMPONENTS } from "./usage.js";
import { captureAgentWorkspaceReadiness } from "./workspace-readiness.js";

const log = createSubsystemLogger("agents/cli-runner");

function stopFallbackAfterToolEffects(
  error: unknown,
  output: Pick<CliOutput, "toolSummary" | "acceptedSessionSpawns">,
): void {
  const completedToolEffects =
    (output.toolSummary?.calls ?? 0) > 0 || hasAcceptedSessionSpawn(output.acceptedSessionSpawns);
  if (completedToolEffects && error instanceof Error) {
    recordModelFallbackStop(error);
  }
}

export async function isCliBindingFlushed(
  sessionId: string | undefined,
  provider: string | undefined,
  workspaceDir?: string,
  options?: {
    skipTranscriptProbe?: boolean;
    env?: NodeJS.ProcessEnv;
    requiredToolResult?: CliNativeToolResultCheckpoint;
  },
): Promise<boolean> {
  if (!provider || !isClaudeCliBackend(provider)) {
    return true;
  }
  if (!sessionId) {
    return false;
  }
  if (options?.skipTranscriptProbe) {
    return true;
  }
  const requiredToolResult = options?.requiredToolResult;
  const transcript = { sessionId, workspaceDir, env: options?.env };
  for (const delayMs of options?.requiredToolResult ? [0] : [0, 50, 150]) {
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    if (
      await claudeCliSessionTranscriptHasContent({
        ...transcript,
        requiredToolResult,
      })
    ) {
      return (
        !requiredToolResult ||
        !(await claudeCliSessionTranscriptHasOrphanedToolUse({
          ...transcript,
          scanCompleteTranscript: true,
        }))
      );
    }
  }
  return false;
}

export function runCliAgent(paramsInput: RunCliAgentParams): Promise<EmbeddedAgentRunResult> {
  return runWithCliTurn(paramsInput, runCliAgentInternal);
}

async function runCliAgentInternal(
  params: RunCliAgentParams,
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle,
): Promise<EmbeddedAgentRunResult> {
  assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration!);
  await params.onExecutionStarted?.();
  assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration!);
  let modelExecution: ReturnType<typeof bindOperatorModelExecution>;
  const generationAbortController = new AbortController();
  let generation: Awaited<ReturnType<typeof acquireCronRootTranscriptLease>>;
  assertParticipationRuntime(readRunOperatorAuthority(params)?.participationCeiling, "cli");
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    params.assertCurrent?.();
    modelExecution?.assertCurrent();
    generation?.assertCurrent();
  };
  assertCurrent();
  try {
    const target = params.sessionTarget;
    generation =
      target && !params.sessionManager && !params.isolatedCompletion
        ? await acquireCronRootTranscriptLease(
            chatRef({ ...target, sessionKey: params.sessionKey ?? target.sessionKey }),
            {
              sessionId: params.sessionId,
              lifecycleRevision:
                params.expectedLifecycleRevision ?? params.sessionEntry?.lifecycleRevision,
            },
            (reason) => generationAbortController.abort(reason),
          )
        : undefined;
    const hookResult = await runCliBeforeAgentReply(params, assertCurrent);
    if (hookResult) {
      return hookResult;
    }
    assertRunModelAllowed(params, params.requesterModel);
    modelExecution = bindOperatorModelExecution(
      readRunOperatorAuthority(params),
      params.requesterModel,
      params.mapOperatorAuthorizationError,
    );
    const abortSignals = [
      params.abortSignal,
      modelExecution?.signal,
      generation ? generationAbortController.signal : undefined,
    ].filter((signal) => signal !== undefined);
    const runParams =
      modelExecution || generation
        ? {
            ...params,
            abortSignal: abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0],
            assertCurrent,
          }
        : { ...params, assertCurrent };
    const workspace = params.isolatedCompletion
      ? undefined
      : captureAgentWorkspaceReadiness(params.sessionKey);
    if (workspace) {
      await racePromiseWithAbortSignal(workspace.waitUntilReady(), runParams.abortSignal);
      assertCurrent();
    }
    const { prepareCliRunContext } = await import("./cli-runner/prepare.runtime.js");
    let context: PreparedCliRunContext;
    try {
      context = await prepareCliRunContext(runParams);
    } catch (error) {
      await settleCliPreparationError(error, runParams);
      throw error;
    }
    diagnosticLifecycle?.setExecutionContext(context.params);
    diagnosticLifecycle?.publishCapturedContent({
      userPrompt: context.params.prompt,
    });
    return await runPreparedCliAgent(context, diagnosticLifecycle);
  } finally {
    generation?.release();
    modelExecution?.release();
  }
}

export async function runPreparedCliAgent(
  context: PreparedCliRunContext,
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle,
): Promise<EmbeddedAgentRunResult> {
  return await runWithTurnObjectCensus(
    "cli",
    resolveRunCensusTrigger(context.params),
    context,
    () => runPreparedCliAgentWithCaller(context, diagnosticLifecycle),
    ({ meta }) =>
      meta.aborted || meta.timeoutPhase
        ? "aborted"
        : meta.agentTerminal?.agentSuccess === "false"
          ? "error"
          : "ok",
    { signal: context.params.abortSignal, isAbortedError: isCliTurnCensusAborted },
  );
}

function isCliTurnCensusAborted(error: unknown): boolean {
  return isAbortError(error) || findCliTimeoutError(error) !== undefined;
}

async function runPreparedCliAgentWithCaller(
  context: PreparedCliRunContext,
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle,
): Promise<EmbeddedAgentRunResult> {
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: context.params.admittedRunContext,
    agentId: context.params.agentId,
    sessionKey: context.params.sessionKey,
    runtimePolicySessionKey: context.params.runtimePolicySessionKey,
    approvalSignals: context.params.abortSignal ? [context.params.abortSignal] : undefined,
  });
  return await withGatewayToolCallerIdentity(
    caller && {
      ...caller,
      watchdogAttempt: context.params.diagnosticOwner?.watchdogAttempt,
    },
    () =>
      settlePreparedCliRunWithTrajectory(context, diagnosticLifecycle, (complete) =>
        runPreparedCliAgentOwned(context, complete, diagnosticLifecycle),
      ),
  );
}

async function runPreparedCliAgentOwned(
  context: PreparedCliRunContext,
  complete: (result: EmbeddedAgentRunResult) => void,
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle,
): Promise<EmbeddedAgentRunResult> {
  let executePreparedCliRun: typeof import("./cli-runner/execute.runtime.js").executePreparedCliRun;
  const { params, modelId } = context;
  const { provider, sessionId: runSessionId, lane } = params;
  const cliFailoverContext = { provider, model: modelId, sessionId: runSessionId, lane };
  const sessionBindingDisabled = context.preparedBackend.backend.sessionMode === "none";
  const preparedContextAgentMeta: Pick<
    EmbeddedAgentMeta,
    "contextTokens" | "contextTokensSource" | "cliUsageWrite"
  > =
    isClaudeCliBackend(params.provider) && context.contextWindowInfo
      ? {
          contextTokens: context.contextWindowInfo.tokens,
          contextTokensSource: "resolved" as const,
        }
      : {};
  const resultContext = { context, preparedContextAgentMeta, sessionBindingDisabled };
  const isolatedCompletion = params.isolatedCompletion === true;
  const controlOperation = params.controlOperation !== undefined;
  const turnSideEffectsDisabled = isolatedCompletion || controlOperation;
  const hookRunner = turnSideEffectsDisabled ? undefined : getGlobalHookRunner();
  const hasLlmInputHooks =
    !isIncognitoSessionKey(params.sessionKey) && hookRunner?.hasHooks("llm_input") === true;
  const hasLlmOutputHooks = hookRunner?.hasHooks("llm_output") === true;
  const hasAgentEndHooks = hookRunner?.hasHooks("agent_end") === true;
  const hasBeforeAgentRunHooks = hookRunner?.hasHooks("before_agent_run") === true;
  const needsHookHistory = hasLlmInputHooks || hasAgentEndHooks || hasBeforeAgentRunHooks;
  context.submittedUserTurns = hasAgentEndHooks ? [] : undefined;
  const turnTaint = (context.turnTaint = { observed: false });
  let historyMessages: unknown[] = [];
  let promptImages: ImageContent[] | undefined;
  const forkImages = context.historyImages ?? context.forkImages;
  let inspectedForkImages = forkImages;
  let promptImageFailedCount = 0;
  const promptForHooks = context.promptForHooks ?? params.prompt;
  const contextWindowFields = () => ({
    ...(context.contextWindowInfo?.tokens
      ? { contextTokenBudget: context.contextWindowInfo.tokens }
      : {}),
    ...(context.contextWindowInfo?.source
      ? { contextWindowSource: context.contextWindowInfo.source }
      : {}),
    ...(context.contextWindowInfo?.referenceTokens
      ? { contextWindowReferenceTokens: context.contextWindowInfo.referenceTokens }
      : {}),
  });
  const hookContext = {
    runId: params.runId,
    readOnly: resolveEffectiveSessionReadOnly({
      sessionPermissionPolicy: params.sessionEntry?.permissionMode
        ? { mode: params.sessionEntry.permissionMode }
        : undefined,
      participationCeiling: readRunOperatorAuthority(context.params)?.participationCeiling,
    }),
    jobId: params.jobId,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    ...(context.memoryAudience ? { memoryAudience: context.memoryAudience } : {}),
    workspaceDir: params.workspaceDir,
    trigger: params.trigger,
    toolNames: context.toolNames,
    ...(params.config ? { config: params.config } : {}),
    ...contextWindowFields(),
    ...buildAgentHookContextChannelFields(params),
    ...buildAgentHookContextIdentityFields(params),
  } as const;

  context.beforeModelRequest = createCliRunModelRequestGate({
    hookRunner: params.controlOperation === "fork" ? getGlobalHookRunner() : hookRunner,
    hookContext: buildAgentHookContext(hookContext),
    run: params,
    beforePrompt: () => startCliPromptHook(params),
    model: context.modelId,
    prompt: promptForHooks,
    history: () => historyMessages,
  });

  const buildAgentEndMessages = (lastAssistant?: unknown): unknown[] => {
    const persistedUser = params.userTurnTranscriptRecorder?.getPersistedMessage?.();
    return buildAgentHookConversationMessages({
      historyMessages,
      currentTurnMessages: [
        persistedUser ?? buildCliHookUserMessage(promptForHooks),
        ...(context.submittedUserTurns?.flatMap((recorder) => {
          const message = recorder.getPersistedMessage?.();
          return message ? [message] : [];
        }) ?? []),
        ...(lastAssistant ? [lastAssistant] : []),
      ],
    });
  };

  const finishAgentEndHook = async (
    messages: unknown[],
    error?: string,
    completedTurn?: AgentHarnessHookContext["completedTurn"],
  ) => {
    if (params.beforePrompt && hookRunner?.hasHooks("agent_end")) {
      await params.beforePrompt();
    }
    return runCliAgentEndHook(params, {
      event: {
        messages,
        success: error === undefined,
        ...(error !== undefined ? { error } : {}),
        durationMs: Date.now() - context.started,
      },
      ctx: { ...hookContext, completedTurn },
      hookRunner,
    });
  };
  const finishFailedAgentEndHook = (error: unknown) =>
    finishAgentEndHook(buildAgentEndMessages(), formatErrorMessage(error));

  const finishBlockedRun = async (message: string, pluginId: string) => {
    await persistCliRunBlock(params, { message, pluginId });
    await finishAgentEndHook(
      buildAgentHookConversationMessages({
        historyMessages,
        currentTurnMessages: [buildCliHookUserMessage(message)],
      }),
      message,
    );
    return buildBlockedCliRunResult({ ...resultContext, message });
  };

  let userTurnHandled = false;
  const persistStoppedFirstCliSession = async (
    error: unknown,
    output: CliOutput,
    cliSessionIdToUse: string | undefined,
    requiredToolResult?: CliNativeToolResultCheckpoint,
  ) => {
    const sessionId = output.sessionId;
    if (
      !params.persistStoppedFirstCliSession ||
      !(
        (output.terminalInterruption && isAgentRunDirectAbortReason(error)) ||
        readCliStreamRefusalOutput(error) === output
      ) ||
      !sessionId ||
      cliSessionIdToUse ||
      resolveCliSessionId(context.reusableCliSession) ||
      sessionBindingDisabled ||
      !isClaudeCliBackend(params.provider) ||
      !(await isCliBindingFlushed(sessionId, params.provider, context.cwd ?? context.workspaceDir, {
        env: resolveCliChildEnv(context.preparedBackend).env,
        requiredToolResult,
      }))
    ) {
      return;
    }
    try {
      const reseedReceipt = buildCliReseedReceipt({
        runParams: params,
        output,
        usedHistoryPrompt: context.openClawHistoryPrompt !== undefined,
        userTurnHandled,
      });
      const binding = buildCliSessionBinding(context, sessionId, output, reseedReceipt);
      const replacesInvalidatedSessionId =
        context.reusableCliSession.mode === "invalidate"
          ? (params.cliSessionBinding?.sessionId ?? params.cliSessionId)?.trim() || undefined
          : undefined;
      await (replacesInvalidatedSessionId
        ? params.persistStoppedFirstCliSession(binding, { replacesInvalidatedSessionId })
        : params.persistStoppedFirstCliSession(binding));
    } catch (persistError) {
      log.warn(
        `CLI run ${params.runId} could not keep its stopped first session: ${formatErrorMessage(persistError)}`,
      );
    }
  };

  const executeCliAttempt = async (cliSessionIdToUse?: string, options?: CliRecoveryOptions) => {
    const timeoutMs = options?.timeoutMs ?? params.timeoutMs;
    const forkCliSessionOnResume =
      options?.forkCliSessionOnResume ?? context.params.forkCliSessionOnResume;
    const cliSessionResumeAt =
      cliSessionIdToUse && forkCliSessionOnResume
        ? (options?.resumeAt ?? context.params.cliSessionResumeAt)
        : undefined;
    let forkSuccessor: string | undefined;
    const persistCliSessionForkSuccessor =
      options?.onForkSuccessorPersisted && context.params.persistCliSessionForkSuccessor
        ? async (sessionId: string) => {
            await context.params.persistCliSessionForkSuccessor?.(sessionId);
            forkSuccessor = sessionId;
            options.onForkSuccessorPersisted?.(sessionId);
          }
        : context.params.persistCliSessionForkSuccessor;
    const attemptContext =
      timeoutMs === params.timeoutMs &&
      forkCliSessionOnResume === context.params.forkCliSessionOnResume &&
      cliSessionResumeAt === context.params.cliSessionResumeAt &&
      persistCliSessionForkSuccessor === context.params.persistCliSessionForkSuccessor
        ? context
        : {
            ...context,
            params: {
              ...context.params,
              timeoutMs,
              forkCliSessionOnResume,
              cliSessionResumeAt,
              persistCliSessionForkSuccessor,
            },
          };
    diagnosticLifecycle?.setPhase("send");
    const nativeReplies = collectCliNativeReplies(
      params,
      context.modelId,
      context.memoryScribe?.formatReport,
    );
    const nativeOutput = await executePreparedCliRun(
      attemptContext,
      cliSessionIdToUse,
      diagnosticLifecycle || promptImages || !turnSideEffectsDisabled
        ? {
            promptImages,
            promptImageFailedCount,
            forkImages: hasBeforeAgentRunHooks ? inspectedForkImages : forkImages,
            ...(turnSideEffectsDisabled ? {} : nativeReplies.callbacks),
            ...(diagnosticLifecycle
              ? {
                  onPhase: diagnosticLifecycle.setPhase,
                  onPromptPrepared: (prompt: string) =>
                    diagnosticLifecycle.publishCapturedContent({ userPrompt: prompt }),
                }
              : {}),
          }
        : undefined,
    ).catch(async (error: unknown) => {
      const stopped = readStoppedCliToolSession(error);
      if (stopped) {
        await persistStoppedFirstCliSession(
          params.abortSignal?.reason,
          {
            text: "",
            sessionId: stopped.checkpoint.sessionId,
            terminalInterruption: { reason: "aborted" },
            finalPromptText: stopped.finalPromptText,
          },
          cliSessionIdToUse,
          stopped.checkpoint,
        );
      }
      const refused = readCliStreamRefusalOutput(error);
      if (refused) {
        stopFallbackAfterToolEffects(error, refused);
        await persistStoppedFirstCliSession(error, refused, cliSessionIdToUse);
      }
      await nativeReplies.persistFailed(error);
      throw error;
    });
    const report = context.memoryScribe?.formatReport(
      nativeOutput.rawFinalText ?? nativeOutput.rawText ?? nativeOutput.text,
    );
    const output = report
      ? {
          ...nativeOutput,
          text: report,
          ...(nativeOutput.pendingNativeText ? { pendingNativeText: report } : {}),
        }
      : nativeOutput;
    const usedHistoryPrompt =
      cliSessionIdToUse === undefined && context.openClawHistoryPrompt !== undefined;
    const restart = isAgentRunRestartAbortReason(params.abortSignal?.reason);
    async function persistTurn(cliSessionId: string | undefined, usage?: Usage) {
      const out: CliOutput =
        restart && output.stoppedTurn && !output.terminalInterruption
          ? { ...output, terminalInterruption: { reason: "aborted" } }
          : output;
      const reply = restart ? prepareCliRunTerminalReply(context, out) : preparedReply;
      const parts = (reply.text && out.streamedTextParts) || reply.textParts;
      const { privateCompletion, inputProvenance } = params;
      const hooked = hookRunner?.hasHooks("before_message_write");
      const delivery = !privateCompletion && out.preToolText?.length && !restart;
      const rows = resolveCliAssistantRows({
        output: out,
        restart,
        preserveNativeWrites:
          restart || privateCompletion || isHostGeneratedInputProvenance(inputProvenance) || hooked,
        deliveryText: delivery ? (parts?.join("\n\n") ?? reply.text) : undefined,
        finalMessageText: reply.nativeFinalText,
        cliSessionId,
        nativeReplies: nativeReplies.replies.values(),
        savedReplies: nativeReplies.turn.savedByReplyKey,
        sourceReplyWasDelivered: reply.sourceReplyMirror.delivered,
      });
      const tail = restart && out.terminalInterruption && !rows.nativeIdentity ? rows.text : "";
      const safe = (s: string) =>
        sanitizeAssistantVisibleTextWithProfile(s, "history") === s && !hasCliRawToolProtocol(s);
      const bound = forkCliSessionOnResume ? forkSuccessor : cliSessionIdToUse;
      const own = tail && bound ? await readClaudeCliFallbackSeed({ cliSessionId: bound }) : null;
      const turns = own?.recentTurns ?? [];
      const recorded = turns.slice(turns.findLastIndex((m) => m.role === "user") + 1).some((m) => {
        const meta = m["__openclaw"] as { externalId?: string } | undefined; // SAFETY: parseClaudeCliHistoryEntry sets externalId only from a normalized string UUID.
        const seen = nativeReplies.replies.has(meta?.externalId ?? "");
        return !seen && extractAssistantTranscriptSourceText(m)?.startsWith(tail);
      });
      return persistCliAssistantTranscript({
        runParams: params,
        turn: nativeReplies.turn,
        ...rows,
        text: tail && (recorded || !safe(tail)) ? "" : rows.text,
        modelId: context.modelId,
        usage,
        stopReason: resolveCliAssistantStopReason(out),
        yielded: out.yielded,
        contextHandoff: usedHistoryPrompt ? context.contextHandoff : undefined,
        tainted: turnTaint.observed,
      });
    }
    try {
      params.assertCurrent?.();
      (restart ? params.abortSignal : undefined)?.throwIfAborted();
    } catch (error) {
      await persistStoppedFirstCliSession(error, output, cliSessionIdToUse);
      if (restart && !turnSideEffectsDisabled && !output.yielded && nativeOutput.text) {
        const id = forkCliSessionOnResume ? forkSuccessor : (output.sessionId ?? cliSessionIdToUse);
        await persistTurn(id).catch((e: unknown) => log.warn(`CLI save: ${formatErrorMessage(e)}`));
      }
      throw error;
    }
    diagnosticLifecycle?.setPhase("resolve");
    const preparedReply = prepareCliRunTerminalReply(
      context,
      report ? { ...output, rawFinalText: report } : output,
    );
    const { completedFinalSource } = preparedReply;
    const assistantText = preparedReply.text;
    const replyExpectation = resolveReplyExpectation(params);
    const authoredSilenceSettlesTurn =
      preparedReply.terminalReply.disposition === "silent" &&
      !hasAcceptedSessionSpawn(output.acceptedSessionSpawns) &&
      !hasVisibleOutboundDeliveryEvidence(output);
    if (
      !output.terminalInterruption &&
      !output.yielded &&
      ((replyExpectation === "result-required" &&
        !params.controlOperation &&
        !(isolatedCompletion && params.outputTextPolicy === "strict-visible") &&
        preparedReply.terminalReply.disposition !== "visible" &&
        !authoredSilenceSettlesTurn &&
        !completedFinalSource) ||
        (isRequiredReplyExpectation(replyExpectation) &&
          !output.text.trim() &&
          !params.controlOperation &&
          resolveSourceReplyDelivery(output) === "missing" &&
          !output.toolMediaUrls?.length &&
          !hasCompletionMessageSessionSpawn(output.acceptedSessionSpawns) &&
          !(isolatedCompletion && params.outputTextPolicy === "strict-visible")))
    ) {
      const process = output.diagnostics?.process;
      if (process) {
        const diagnostics = [
          `backend=${process.backendId}`,
          `reason=${process.processReason}`,
          `exitCode=${process.exitCode ?? "null"}`,
          `exitSignal=${process.exitSignal ?? "null"}`,
          `durationMs=${process.durationMs}`,
          `stdoutBytes=${process.stdoutBytes}`,
          `stdoutHash=${process.stdoutHash}`,
          `stderrBytes=${process.stderrBytes}`,
          `stderrHash=${process.stderrHash}`,
          `useResume=${process.useResume ? "true" : "false"}`,
        ].join(" ");
        cliBackendLog.warn(`cli empty response diagnostics: ${diagnostics}`);
      }
      const error = createCliFailoverError(
        "CLI backend returned an empty response.",
        "empty_response",
        cliFailoverContext,
      );
      stopFallbackAfterToolEffects(error, output);
      await nativeReplies.persistFailed(error);
      throw attachCliMessagingDeliveryEvidence(error, output);
    }
    const assistantTexts = assistantText ? [assistantText] : [];
    const lastAssistant =
      assistantText.length > 0
        ? buildCliHookAssistantMessage({
            text: assistantText,
            provider: params.provider,
            model: context.modelId,
            usage: output.usage,
            stopReason: resolveCliAssistantStopReason(output),
          })
        : undefined;
    if (hasLlmOutputHooks) {
      runAgentHarnessLlmOutputHook({
        event: {
          runId: params.runId,
          sessionId: params.sessionId,
          provider: params.provider,
          model: context.modelId,
          ...contextWindowFields(),
          resolvedRef: `${params.provider}/${context.modelId}`,
          assistantTexts,
          ...(lastAssistant ? { lastAssistant } : {}),
          ...(output.usage ? { usage: output.usage } : {}),
        },
        ctx: hookContext,
        hookRunner,
      });
    }
    return {
      output,
      preparedReply,
      assistantText,
      lastAssistant,
      persistTurn,
      usedHistoryPrompt,
    };
  };

  const executeRun = async (): Promise<EmbeddedAgentRunResult> => {
    if (
      context.reusableCliSession.mode === "invalidate" &&
      context.reusableCliSession.invalidatedReason === "missing-transcript"
    ) {
      const sessionId = params.cliSessionBinding?.sessionId ?? params.cliSessionId;
      if (sessionId) {
        await params.onMissingCliSessionTranscript?.(sessionId);
      }
    }
    ({ executePreparedCliRun } = await import("./cli-runner/execute.runtime.js"));
    if (needsHookHistory || context.beforeModelRequest) {
      historyMessages = await loadCliSessionHistoryMessages(params);
    }
    if (turnSideEffectsDisabled) {
      const reusableCliSessionId = isolatedCompletion
        ? undefined
        : resolveCliSessionId(context.reusableCliSession);
      if (!isolatedCompletion && !reusableCliSessionId) {
        throw new Error(
          `CLI backend ${context.backendResolved.id} cannot ${params.controlOperation} without a reusable native session.`,
        );
      }
      const finishAttempt = async (
        { output, preparedReply, usedHistoryPrompt }: Awaited<ReturnType<typeof executeCliAttempt>>,
        nativeSessionId?: string,
      ) =>
        buildCliRunResult({
          ...resultContext,
          output,
          preparedReply,
          effectiveCliSessionId: nativeSessionId && (output.sessionId ?? nativeSessionId),
          bindingFlushOk: true,
          assistantTranscriptOwned: false,
          usedHistoryPrompt,
          userTurnHandled,
        });
      if (params.controlOperation === "fork") {
        return await runCliRecovery({ context, executeAttempt: executeCliAttempt, finishAttempt });
      }
      return await finishAttempt(
        await executeCliAttempt(reusableCliSessionId),
        reusableCliSessionId,
      );
    }
    const contextEngineHistoryMessages = await startCliContextEngineTurn(context);
    const finishCliAttempt = async (
      result: Awaited<ReturnType<typeof executeCliAttempt>>,
      fallbackCliSessionId?: string,
    ) => {
      const {
        output,
        preparedReply,
        assistantText,
        lastAssistant,
        persistTurn,
        usedHistoryPrompt,
      } = result;
      let completed: EmbeddedAgentRunResult | undefined;
      try {
        const terminalInterruption = output.terminalInterruption;
        const effectiveCliSessionId = output.sessionId ?? fallbackCliSessionId;
        const bindingFlushOk = sessionBindingDisabled
          ? true
          : await isCliBindingFlushed(
              effectiveCliSessionId,
              params.provider,
              context.cwd ?? context.workspaceDir,
              {
                skipTranscriptProbe: acceptsCliLiveSession(context),
                env: resolveCliChildEnv(context.preparedBackend).env,
              },
            );
        let childUsage: Awaited<ReturnType<typeof readClaudeChildUsage>> | undefined;
        if (
          output.childRuns?.runs.length &&
          context.executionTarget.kind === "plugin" &&
          context.backendResolved.pluginId === "anthropic" &&
          context.backendResolved.id === "claude-cli"
        ) {
          const { env } = resolveCliChildEnv(context.preparedBackend);
          childUsage = await readClaudeChildUsage(output.childRuns, {
            workspaceDir: context.cwd ?? context.workspaceDir,
            homeDir: env.HOME,
            configDir: env.CLAUDE_CONFIG_DIR,
          });
        } else if (
          context.backendResolved.id === "claude-cli" &&
          output.toolSummary?.tools.some(isClaudeForegroundAgentToolName)
        ) {
          childUsage = { calls: [], incomplete: true };
        }
        const pricedUsage = await buildCliAssistantTranscriptUsage({
          childUsage,
          runParams: params,
          modelId: context.modelId,
          agentDir: context.agentDir,
          usage: output.usage,
          turnUsage: output.diagnosticUsage,
        });
        const agentEndMessages = buildAgentEndMessages(lastAssistant);
        const assistantTranscript = await persistTurn(effectiveCliSessionId, pricedUsage.usage);
        if (assistantTranscript.cliUsageWrite) {
          preparedContextAgentMeta.cliUsageWrite = assistantTranscript.cliUsageWrite;
        }
        const runResult = buildCliRunResult({
          ...resultContext,
          preparedContextAgentMeta: {
            ...resultContext.preparedContextAgentMeta,
            ...(pricedUsage.costUsd !== undefined ? { costUsd: pricedUsage.costUsd } : {}),
          },
          output: assistantTranscript.committedCheckpointId
            ? { ...output, resumeCheckpointId: assistantTranscript.committedCheckpointId }
            : output,
          preparedReply,
          effectiveCliSessionId,
          bindingFlushOk,
          assistantTranscriptOwned: assistantTranscript.owned,
          assistantTranscriptIdempotencyKey: assistantTranscript.idempotencyKey,
          usedHistoryPrompt,
          userTurnHandled,
        });
        const { status: costStatus, total: costTotal } = pricedUsage.usage.cost;
        if (
          runResult.meta.agentMeta?.usage &&
          (costStatus === "partial" || costStatus === "unavailable")
        ) {
          // Raw usage would be priced again later, without the child calls or their missing prices.
          runResult.meta.agentMeta.usage = {
            ...runResult.meta.agentMeta.usage,
            cost: costTotal > 0 ? { total: costTotal } : undefined,
            costStatus: costTotal > 0 ? "partial" : "unavailable",
          };
        }
        if (childUsage && runResult.meta.agentMeta) {
          const { totalTokens: _pricedTotal, ...buckets } = pricedUsage.usage;
          const parent = output.diagnosticUsage;
          for (const key of USAGE_COST_COMPONENTS) {
            buckets[key] =
              (parent?.[key] ?? 0) +
              childUsage.calls.reduce((sum, { usage }) => sum + (usage[key] ?? 0), 0);
          }
          const totalTokens =
            Math.max(
              parent?.total ?? 0,
              USAGE_COST_COMPONENTS.reduce((sum, key) => sum + (parent?.[key] ?? 0), 0),
            ) +
            childUsage.calls.reduce(
              (sum, { usage }) =>
                sum + USAGE_COST_COMPONENTS.reduce((count, key) => count + (usage[key] ?? 0), 0),
              0,
            );
          const parentReport = output.diagnosticUsage?.usageReport?.state;
          const tokensComplete =
            !childUsage.incomplete &&
            parentReport !== "unavailable" &&
            parent &&
            [parent.total, ...USAGE_COST_COMPONENTS.map((key) => parent[key])].some(
              (count) => count !== undefined && (count > 0 || parentReport === "available"),
            );
          runResult.meta.agentMeta.diagnosticUsage = {
            ...buckets,
            total: totalTokens,
            usageReport: { state: tokensComplete ? "available" : "unavailable" },
          };
        }
        if (!terminalInterruption && !output.yielded && assistantTranscript.idempotencyKey) {
          completed = runResult;
          complete(runResult);
        }
        await finalizeCliContextEngineTurn({
          context,
          historyMessages: contextEngineHistoryMessages,
          assistantText,
          terminalAnchor: assistantTranscript.terminalAnchor,
          output,
        });
        const interruptionError = terminalInterruption
          ? formatCliTerminalInterruption(terminalInterruption)
          : undefined;
        await finishAgentEndHook(
          agentEndMessages,
          interruptionError,
          assistantTranscript.terminalAnchor,
        );
        return runResult;
      } catch (error) {
        if (completed) {
          log.warn(
            `CLI run ${params.runId} finalization failed after final reply commit: ${formatErrorMessage(error)}`,
          );
          return completed;
        }
        throw attachCliMessagingDeliveryEvidence(error, output);
      }
    };

    const finishDeliveredFailure = async (
      error: unknown,
      bindingReplacedDuringRun: boolean,
    ): Promise<EmbeddedAgentRunResult | undefined> => {
      const evidence = getCliMessagingDeliveryEvidence(error);
      if (!evidence) {
        return undefined;
      }
      await finishFailedAgentEndHook(error);
      return buildCliDeliveredFailure({
        ...resultContext,
        error,
        evidence,
        reusableCliSessionId: resolveCliSessionId(context.reusableCliSession),
        bindingReplacedDuringRun,
      });
    };

    if (params.execCompletion && isBundledClaudeCliBackend(context.backendResolved)) {
      assertCliLiveSessionCapacity(context);
    }
    if ((hasBeforeAgentRunHooks || forkImages?.length) && context.executionTarget.kind !== "node") {
      const loaded = await loadCliPromptImagesOrDegrade({
        prompt: params.prompt,
        imagePrompt: params.imagePrompt,
        workspaceDir: context.workspaceDir,
        agentId: params.agentId,
        config: params.config,
        images: params.images,
        imageOrder: params.imageOrder,
        mediaImageLayout: params.mediaImageLayout,
        media: params.media,
      });
      promptImages = loaded.images;
      promptImageFailedCount = loaded.failedMediaCount;
      params.abortSignal?.throwIfAborted();
      params.assertCurrent?.();
      if (forkImages?.length && (hasBeforeAgentRunHooks || hasLlmInputHooks)) {
        const prompt = resolveCliSessionId(context.reusableCliSession)
          ? params.prompt
          : (context.openClawHistoryPrompt ?? params.prompt);
        inspectedForkImages = selectCliForkImages(prompt, promptImages, forkImages);
      }
    }
    const gateImages = inspectedForkImages?.length
      ? [...inspectedForkImages, ...(promptImages ?? [])]
      : promptImages;
    const gateContext = buildAgentHookContext(hookContext);
    if (hookRunner?.hasHooks("before_agent_run", gateContext)) {
      await startCliPromptHook(params);
    }
    const block = await runBeforeAgentRunGate(
      hookRunner,
      {
        prompt: promptForHooks,
        images: gateImages ?? [],
        systemPrompt: context.systemPrompt,
        messages: buildAgentHookConversationMessages({ historyMessages, currentTurnMessages: [] }),
        channelId: hookContext.channelId,
        accountId: params.agentAccountId,
        senderId: params.senderId ?? undefined,
        senderIsOwner: params.senderIsOwner,
      },
      gateContext,
    );
    if (block) {
      return finishBlockedRun(block.message, block.blockedBy);
    }

    userTurnHandled = await persistApprovedCliUserTurnTranscript(params);
    if (hasLlmInputHooks) {
      await startCliPromptHook(params);
    }
    runAgentHarnessLlmInputHook({
      event: {
        runId: params.runId,
        sessionId: params.sessionId,
        provider: params.provider,
        model: context.modelId,
        systemPrompt: context.systemPrompt,
        prompt: promptForHooks,
        historyMessages,
        imagesCount: (gateImages ?? params.images)?.length ?? 0,
      },
      ctx: hookContext,
      hookRunner,
    });
    return await runCliRecovery({
      context,
      executeAttempt: executeCliAttempt,
      finishAttempt: finishCliAttempt,
      finishDeliveredFailure,
      onTerminalFailure: finishFailedAgentEndHook,
    });
  };

  try {
    const result = await executeRun();
    diagnosticLifecycle?.publishResultContent(result);
    return result;
  } catch (error) {
    throw resolveCliRunError(error, context);
  }
}
