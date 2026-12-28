import { runWithCliHistoryWriter } from "../config/sessions/cli-history-boundary.js";
import { acquireCronRootTranscriptLease } from "../config/sessions/transcript-lease.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../infra/agent-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { ImageContent } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getAgentScopedMediaLocalRoots } from "../media/local-roots.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../plugins/hook-agent-context.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { chatRef } from "../sessions/chat-ref.js";
import { sleep } from "../utils/sleep.js";
import { hasCompletionMessageSessionSpawn } from "./accepted-session-spawn.js";
import { bindOperatorModelExecution, readRunOperatorAuthority } from "./admitted-run-context.js";
import type { CliOutput } from "./cli-output-contracts.js";
import { stopFallbackAfterToolEffects } from "./cli-runner-tool-effects.js";
import { resolveCliAssistantRows } from "./cli-runner/assistant-identity.js";
import { runCliBeforeAgentReply } from "./cli-runner/before-agent-reply.js";
import { acceptsCliLiveSession } from "./cli-runner/cli-live-session-registry.js";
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
import { createCliFailoverError, readCliStreamRefusalOutput } from "./cli-runner/exit-error.js";
import { loadCliPromptImagesOrDegrade } from "./cli-runner/helpers.js";
import { cliBackendLog } from "./cli-runner/log.js";
import type { ClaudeCliRunDiagnosticLifecycle } from "./cli-runner/run-diagnostics.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";
import { prepareCliRunTerminalReply } from "./cli-runner/terminal-reply.js";
import { settlePreparedCliRunWithTrajectory } from "./cli-runner/trajectory.js";
import { runWithCliTurn } from "./cli-runner/turn-admission.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./cli-runner/types.js";
import { claudeCliSessionTranscriptHasContent } from "./command/attempt-execution.helpers.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "./embedded-agent-runner.js";
import { resolveSourceReplyDelivery } from "./embedded-agent-runner/delivery-evidence.js";
import { coerceToFailoverError } from "./failover-error.js";
import { runBeforeAgentRunGate } from "./harness/before-agent-run.js";
import { buildAgentHookContext } from "./harness/hook-context.js";
import { buildAgentHookConversationMessages } from "./harness/hook-history.js";
import {
  runAgentHarnessLlmInputHook,
  runAgentHarnessLlmOutputHook,
} from "./harness/lifecycle-hook-helpers.js";
import { isRequiredReplyExpectation, resolveReplyExpectation } from "./reply-completion.js";
import { isAgentRunDirectAbortReason } from "./run-termination.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
import { captureAgentWorkspaceReadiness } from "./workspace-readiness.js";

const log = createSubsystemLogger("agents/cli-runner");

/** Checks whether a Claude CLI session binding has reached its transcript file. */
export async function isCliBindingFlushed(
  sessionId: string | undefined,
  provider: string | undefined,
  workspaceDir?: string,
  options?: { skipTranscriptProbe?: boolean },
): Promise<boolean> {
  if (!provider || !isClaudeCliBackend(provider)) {
    return true;
  }
  if (!sessionId) {
    return false;
  }
  // Warm-stdin sessions keep continuity in the managed stdio child and do not
  // write native transcripts. Probing them would always clear a valid binding.
  if (options?.skipTranscriptProbe) {
    return true;
  }
  for (const delayMs of [0, 50, 150]) {
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    if (await claudeCliSessionTranscriptHasContent({ sessionId, workspaceDir })) {
      return true;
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
  // The hook gate must fire before prepareCliRunContext — that call allocates
  // backend resources released only by runPreparedCliAgent's try…finally.
  await params.onExecutionStarted?.();
  assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration!);
  let modelExecution: ReturnType<typeof bindOperatorModelExecution>;
  const generationAbortController = new AbortController();
  let generation: Awaited<ReturnType<typeof acquireCronRootTranscriptLease>>;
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
    // Preparation resolves the execution owner and effective capture config;
    // publish both before commentary can arrive from the prepared run. The
    // captured prompt is published by execution, which composes what the CLI
    // actually receives (history reseed, input transforms, context, images).
    diagnosticLifecycle?.setExecutionContext(context.params);
    diagnosticLifecycle?.publishCapturedContent({
      userPrompt: context.params.prompt,
    });
    // Settlement owns post-commit tolerance: an authority loss after the final
    // reply commits records a warning and stays successful (#170757); authority
    // checks live at the protected effect boundaries in the run params instead.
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
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: context.params.admittedRunContext,
    agentId: context.params.agentId,
    sessionKey: context.params.sessionKey,
    approvalSignals: context.params.abortSignal ? [context.params.abortSignal] : undefined,
  });
  return await withGatewayToolCallerIdentity(
    caller && {
      ...caller,
      watchdogAttempt: context.params.diagnosticOwner?.watchdogAttempt,
    },
    () =>
      settlePreparedCliRunWithTrajectory(context, diagnosticLifecycle, (complete) =>
        runWithCliHistoryWriter(context.cliHistoryWriter, () =>
          runPreparedCliAgentOwned(context, complete, diagnosticLifecycle),
        ),
      ),
  );
}

async function runPreparedCliAgentOwned(
  context: PreparedCliRunContext,
  complete: (result: EmbeddedAgentRunResult) => void,
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle,
): Promise<EmbeddedAgentRunResult> {
  let executePreparedCliRun: typeof import("./cli-runner/execute.runtime.js").executePreparedCliRun;
  const { params } = context;
  const cliFailoverContext = {
    provider: params.provider,
    model: context.modelId,
    sessionId: params.sessionId,
    lane: params.lane,
  };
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
  const hasLlmInputHooks = hookRunner?.hasHooks("llm_input") === true;
  const hasLlmOutputHooks = hookRunner?.hasHooks("llm_output") === true;
  const hasAgentEndHooks = hookRunner?.hasHooks("agent_end") === true;
  const hasBeforeAgentRunHooks = hookRunner?.hasHooks("before_agent_run") === true;
  const needsHookHistory = hasLlmInputHooks || hasAgentEndHooks || hasBeforeAgentRunHooks;
  const turnTaint = (context.turnTaint = { observed: false });
  context.submittedUserTurns = hasAgentEndHooks ? [] : undefined;
  let historyMessages: unknown[] = [];
  let promptImages: ImageContent[] | undefined;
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

  const finishAgentEndHook = (messages: unknown[], error?: string) =>
    runCliAgentEndHook(params, {
      event: {
        messages,
        success: error === undefined,
        ...(error !== undefined ? { error } : {}),
        durationMs: Date.now() - context.started,
      },
      ctx: hookContext,
      hookRunner,
    });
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
  // A directly stopped first turn rethrows its abort unsettled: no transcript, hooks,
  // or replay. Its flushed native session is the chat's only continuity, so bind
  // it into the still-empty binding. A first turn whose stream was refused as
  // unparseable is kept the same way so the fallback retry resumes it.
  // Superseded, restarted, resumed, and forked runs keep the abort guards from
  // #147139 and bind nothing here.
  const persistStoppedFirstCliSession = async (
    error: unknown,
    output: CliOutput,
    cliSessionIdToUse: string | undefined,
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
      !(await isCliBindingFlushed(sessionId, params.provider, context.cwd ?? context.workspaceDir))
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
      await params.persistStoppedFirstCliSession(
        buildCliSessionBinding(context, sessionId, output, reseedReceipt),
      );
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
        ? (options?.resumeAt ??
          context.params.cliSessionResumeAt ??
          context.params.cliSessionBinding?.resumeCheckpointId)
        : undefined;
    const persistCliSessionForkSuccessor =
      options?.onForkSuccessorPersisted && context.params.persistCliSessionForkSuccessor
        ? async (sessionId: string) => {
            await context.params.persistCliSessionForkSuccessor?.(sessionId);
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
    // Control operations and isolated completions write no transcript, so they collect none.
    const nativeReplies = collectCliNativeReplies(params, context.modelId);
    const output = await executePreparedCliRun(
      attemptContext,
      cliSessionIdToUse,
      diagnosticLifecycle || promptImages || !turnSideEffectsDisabled
        ? {
            promptImages,
            promptImageFailedCount,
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
      const refused = readCliStreamRefusalOutput(error);
      if (refused) {
        stopFallbackAfterToolEffects(error, refused);
        await persistStoppedFirstCliSession(error, refused, cliSessionIdToUse);
      }
      await nativeReplies.persistFailed(error);
      throw error;
    });
    try {
      params.assertCurrent?.();
    } catch (error) {
      await persistStoppedFirstCliSession(error, output, cliSessionIdToUse);
      throw error;
    }
    // Test facades and non-instrumented executors may not signal the boundary.
    diagnosticLifecycle?.setPhase("resolve");
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const { sourceReplyMirror, completedFinalSource } = preparedReply;
    const assistantText = preparedReply.text;
    const replyExpectation = resolveReplyExpectation(params);
    if (
      !output.terminalInterruption &&
      !output.yielded &&
      ((replyExpectation === "result-required" &&
        !params.controlOperation &&
        !(isolatedCompletion && params.outputTextPolicy === "strict-visible") &&
        preparedReply.terminalReply.disposition !== "visible" &&
        !completedFinalSource) ||
        (isRequiredReplyExpectation(replyExpectation) &&
          !output.text.trim() &&
          !params.controlOperation &&
          resolveSourceReplyDelivery(output) === "missing" &&
          !output.toolMediaUrls?.length &&
          !hasCompletionMessageSessionSpawn(output.acceptedSessionSpawns) &&
          // Strict isolated completion owns valid-empty output after reasoning is removed.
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
      nativeReplies,
      sourceReplyWasDelivered: sourceReplyMirror.delivered,
      usedHistoryPrompt:
        cliSessionIdToUse === undefined && context.openClawHistoryPrompt !== undefined,
    };
  };

  const executeRun = async (): Promise<EmbeddedAgentRunResult> => {
    ({ executePreparedCliRun } = await import("./cli-runner/execute.runtime.js"));
    historyMessages = needsHookHistory ? await loadCliSessionHistoryMessages(params) : [];
    if (turnSideEffectsDisabled) {
      const reusableCliSessionId = isolatedCompletion
        ? undefined
        : resolveCliSessionId(context.reusableCliSession);
      if (!isolatedCompletion && !reusableCliSessionId) {
        throw new Error(
          `CLI backend ${context.backendResolved.id} cannot ${params.controlOperation} without a reusable native session.`,
        );
      }
      const { output, preparedReply, usedHistoryPrompt } =
        await executeCliAttempt(reusableCliSessionId);
      return buildCliRunResult({
        ...resultContext,
        output,
        preparedReply,
        ...(!isolatedCompletion ? { effectiveCliSessionId: reusableCliSessionId } : {}),
        bindingFlushOk: true,
        assistantTranscriptOwned: false,
        usedHistoryPrompt,
        userTurnHandled,
      });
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
        nativeReplies,
        sourceReplyWasDelivered,
        usedHistoryPrompt,
      } = result;
      let completed: EmbeddedAgentRunResult | undefined;
      try {
        const terminalInterruption = output.terminalInterruption;
        const effectiveCliSessionId = output.sessionId ?? fallbackCliSessionId;
        // Native continuity must be resolved before the final transcript commit.
        const bindingFlushOk = sessionBindingDisabled
          ? true
          : await isCliBindingFlushed(
              effectiveCliSessionId,
              params.provider,
              context.cwd ?? context.workspaceDir,
              { skipTranscriptProbe: acceptsCliLiveSession(context) },
            );
        const pricedUsage = await buildCliAssistantTranscriptUsage({
          runParams: params,
          modelId: context.modelId,
          agentDir: context.agentDir,
          usage: output.usage,
          turnUsage: output.diagnosticUsage,
        });
        const agentEndMessages = buildAgentEndMessages(lastAssistant);
        const assistantTranscript = await persistCliAssistantTranscript({
          runParams: params,
          ...resolveCliAssistantRows({
            output,
            finalMessageText: preparedReply.nativeFinalText,
            cliSessionId: effectiveCliSessionId,
            nativeReplies: nativeReplies.replies.values(),
            sourceReplyWasDelivered,
          }),
          modelId: context.modelId,
          usage: pricedUsage.usage,
          stopReason: resolveCliAssistantStopReason(output),
          yielded: output.yielded,
          tainted: turnTaint.observed,
        });
        // Delivered-failure settlement also consumes this decision if finalization throws.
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
        await finishAgentEndHook(agentEndMessages, interruptionError);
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

    if (hasBeforeAgentRunHooks && context.executionTarget.kind !== "node") {
      const loaded = await loadCliPromptImagesOrDegrade({
        prompt: params.prompt,
        imagePrompt: params.imagePrompt,
        workspaceDir: context.workspaceDir,
        localRoots: getAgentScopedMediaLocalRoots(params.config ?? {}, params.agentId),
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
    }
    const block = await runBeforeAgentRunGate(
      hookRunner,
      {
        prompt: promptForHooks,
        images: promptImages ?? [],
        systemPrompt: context.systemPrompt,
        messages: buildAgentHookConversationMessages({ historyMessages, currentTurnMessages: [] }),
        channelId: hookContext.channelId,
        accountId: params.agentAccountId,
        senderId: params.senderId ?? undefined,
        senderIsOwner: params.senderIsOwner,
      },
      buildAgentHookContext(hookContext),
    );
    if (block) {
      return finishBlockedRun(block.message, block.blockedBy);
    }

    userTurnHandled = await persistApprovedCliUserTurnTranscript(params);
    runAgentHarnessLlmInputHook({
      event: {
        runId: params.runId,
        sessionId: params.sessionId,
        provider: params.provider,
        model: context.modelId,
        systemPrompt: context.systemPrompt,
        prompt: promptForHooks,
        historyMessages,
        imagesCount: (promptImages ?? params.images)?.length ?? 0,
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
    // Publish captured content before backend and session cleanup can throw.
    diagnosticLifecycle?.publishResultContent(result);
    return result;
  } catch (error) {
    throw coerceToFailoverError(error, cliFailoverContext) ?? error;
  }
}
