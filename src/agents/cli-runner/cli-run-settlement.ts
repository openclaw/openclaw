import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import type { CliSessionBinding } from "../../config/sessions.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveCompatibleCyberAccessProgram } from "../../shared/model-access-program.js";
import {
  hasAcceptedSessionSpawn,
  hasCompletionMessageSessionSpawn,
} from "../accepted-session-spawn.js";
import {
  filterAgentRunTerminalPayloadsForPresentation,
  sanitizeAgentRunTerminalReply,
} from "../agent-run-terminal-reply.js";
import {
  externalCliDiscoveryForProviderAuth,
  loadAuthProfileStoreForRuntimeAsync,
  markAuthProfileFailure,
  markAuthProfileSuccess,
  type AuthProfileStore,
} from "../auth-profiles.js";
import type { CliOutput, CliTerminalInterruption } from "../cli-output-contracts.js";
import {
  shouldClearFailedCliSessionBinding,
  shouldClearInterruptedCliSessionBinding,
} from "../cli-session.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "../embedded-agent-runner.js";
import {
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleOutboundDeliveryEvidence,
  resolveExplicitFinalSourceReplyDeliveryEvidence,
} from "../embedded-agent-runner/delivery-evidence.js";
import { resolveAuthProfileFailureReason } from "../embedded-agent-runner/run/auth-profile-failure-policy.js";
import { mergeAttemptToolMediaPayloads } from "../embedded-agent-runner/run/tool-media-payloads.js";
import { isFailoverError } from "../failover-error.js";
import { readErrorRetrySignal } from "../failover/retry-evidence.js";
import { resolveCyberAccessProgramForProvider } from "../model-catalog-access-programs.js";
import { resolveConfiguredCyberAccessProgram } from "../model-extra-params.js";
import {
  createMissingReplyNotice,
  MISSING_REPLY_NOTICE_TEXT,
  resolveReplyCompletion,
  resolveReplyExpectation,
  shouldDeliverMissingReplyNotice,
} from "../reply-completion.js";
import { recordAgentCleanupFailure } from "../run-cleanup-timeout.js";
import { CliAuthProfilePreparationError } from "./auth-profile-preparation-error.js";
import { preserveCliRequiredCleanupStop, runCliCleanup } from "./cleanup.js";
import { resolveCliSessionId } from "./cli-run-recovery.js";
import type { CliAssistantTranscriptSources } from "./cli-run-transcript.js";
import { projectCliMessagingDeliveryEvidence } from "./delivery-evidence.js";
import { hashCliReseedPrompt } from "./reseed-envelope.js";
import type { ClaudeCliRunDiagnosticLifecycle } from "./run-diagnostics.js";
import {
  resolveCliSourceReplyMirror,
  shouldSuppressCliAutomaticFinal,
  type prepareCliRunTerminalReply,
} from "./terminal-reply.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

const log = createSubsystemLogger("agents/cli-runner");

export function formatCliTerminalInterruption(interruption: CliTerminalInterruption): string {
  return `CLI turn ${interruption.reason} after partial output`;
}

export function buildCliReseedReceipt(params: {
  runParams: RunCliAgentParams;
  output: Pick<CliOutput, "finalPromptText">;
  usedHistoryPrompt: boolean;
  userTurnHandled: boolean;
}): CliSessionBinding["reseedReceipt"] {
  const { runParams, output } = params;
  if (
    !params.usedHistoryPrompt ||
    !isClaudeCliBackend(runParams.provider) ||
    output.finalPromptText === undefined ||
    !params.userTurnHandled ||
    !runParams.sessionId
  ) {
    return undefined;
  }
  return {
    version: 1,
    promptHash: hashCliReseedPrompt(output.finalPromptText),
    localSessionId: runParams.sessionId,
    userTurnDisposition: runParams.userTurnTranscriptRecorder?.hasPersisted()
      ? "persisted"
      : "omitted",
  };
}

export function buildCliSessionBinding(
  context: PreparedCliRunContext,
  sessionId: string,
  output: Pick<CliOutput, "resumeCheckpointId" | "terminalInterruption">,
  reseedReceipt?: CliSessionBinding["reseedReceipt"],
): CliSessionBinding {
  return {
    sessionId,
    ...(context.effectiveAuthProfileId ? { authProfileId: context.effectiveAuthProfileId } : {}),
    ...(output.resumeCheckpointId ? { resumeCheckpointId: output.resumeCheckpointId } : {}),
    ...(context.authEpoch ? { authEpoch: context.authEpoch } : {}),
    authEpochVersion: context.authEpochVersion,
    ...(context.extraSystemPromptHash
      ? { extraSystemPromptHash: context.extraSystemPromptHash }
      : {}),
    ...(context.messageToolPolicyHash
      ? { messageToolPolicyHash: context.messageToolPolicyHash }
      : {}),
    ...(context.promptToolNamesHash ? { promptToolNamesHash: context.promptToolNamesHash } : {}),
    ...(context.cwdHash ? { cwdHash: context.cwdHash } : {}),
    ...(context.preparedBackend.mcpConfigHash
      ? { mcpConfigHash: context.preparedBackend.mcpConfigHash }
      : {}),
    ...(context.preparedBackend.mcpResumeHash
      ? { mcpResumeHash: context.preparedBackend.mcpResumeHash }
      : {}),
    ...(reseedReceipt ? { reseedReceipt } : {}),
    ...(context.transcriptCursor && !output.terminalInterruption
      ? {
          transcriptCursor: {
            ...context.transcriptCursor,
            userEntryId: context.params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId,
          },
        }
      : {}),
  };
}

async function settleCliAuthProfile(params: {
  store: AuthProfileStore;
  profileId: string;
  provider: string;
  agentDir?: string;
  terminal:
    | { outcome: "success"; modelId?: string }
    | {
        outcome: "failure";
        error: unknown;
        config?: RunCliAgentParams["config"];
        runId: string;
        modelId?: string;
      };
}): Promise<void> {
  try {
    if (params.terminal.outcome === "success") {
      await markAuthProfileSuccess({
        store: params.store,
        profileId: params.profileId,
        provider: params.provider,
        modelId: params.terminal.modelId,
        agentDir: params.agentDir,
      });
      return;
    }
    const error = params.terminal.error;
    const reason = resolveAuthProfileFailureReason({
      failoverReason: isFailoverError(error) ? error.reason : null,
      providerStarted:
        isFailoverError(error) && error.reason === "timeout"
          ? error.cliTimeout?.observedActivity
          : undefined,
    });
    if (reason) {
      await markAuthProfileFailure({
        store: params.store,
        profileId: params.profileId,
        reason,
        cfg: params.terminal.config,
        agentDir: params.agentDir,
        runId: params.terminal.runId,
        modelId: params.terminal.modelId,
        ...readErrorRetrySignal(formatErrorMessage(error), error),
      });
    }
  } catch (error) {
    log.warn(
      `CLI auth-profile ${params.terminal.outcome} settlement failed: ${formatErrorMessage(error)}`,
    );
  }
}

export function isClaudeCliBackend(provider: string): boolean {
  return provider.trim().toLowerCase() === "claude-cli";
}

export async function settleCliPreparationError(
  error: unknown,
  params: RunCliAgentParams,
): Promise<void> {
  try {
    params.assertCurrent?.();
    if (!(error instanceof CliAuthProfilePreparationError)) {
      return;
    }
    const store = await loadAuthProfileStoreForRuntimeAsync(error.agentDir, {
      externalCli: externalCliDiscoveryForProviderAuth({
        cfg: params.config,
        provider: error.provider,
        profileId: error.profileId,
      }),
    });
    await settleCliAuthProfile({
      store,
      profileId: error.profileId,
      provider: error.provider,
      agentDir: error.agentDir,
      terminal: {
        outcome: "failure",
        error,
        config: params.config,
        runId: params.runId,
        modelId: params.model,
      },
    });
  } finally {
    const reportCleanupError = (cleanupError: unknown) => {
      recordAgentCleanupFailure();
      log.warn(`bundle-mcp preparation cleanup failed: ${formatErrorMessage(cleanupError)}`);
    };
    try {
      await retireCliRunMcpRuntime(params, reportCleanupError);
    } catch (cleanupError) {
      reportCleanupError(cleanupError);
    }
  }
}

async function retireCliRunMcpRuntime(
  params: RunCliAgentParams,
  onError: (error: unknown) => void,
): Promise<void> {
  if (params.cleanupBundleMcpOnRunEnd !== true) {
    return;
  }
  const { retireSessionMcpRuntime } = await import("../agent-bundle-mcp-tools.js");
  await runCliCleanup(params, "cli-bundle-mcp-retire", async () => {
    await retireSessionMcpRuntime({
      sessionId: params.sessionId,
      reason: "cli-run-end",
      preserveActiveLeases: true,
      onError,
    });
  });
}

export async function settlePreparedCliRun(params: {
  context: PreparedCliRunContext;
  diagnosticLifecycle?: ClaudeCliRunDiagnosticLifecycle;
  run: (complete: (result: EmbeddedAgentRunResult) => void) => Promise<EmbeddedAgentRunResult>;
}): Promise<EmbeddedAgentRunResult> {
  const { context, diagnosticLifecycle, run } = params;
  const runParams = context.params;
  let completed: EmbeddedAgentRunResult | undefined;
  const warnAfterCommit = (error: unknown) =>
    log.warn(
      `CLI run ${runParams.runId} settlement failed after final reply commit: ${formatErrorMessage(error)}`,
    );
  let outcome: { result: EmbeddedAgentRunResult } | { error: unknown };
  try {
    outcome = {
      result: await run((result) => {
        completed = result;
      }),
    };
  } catch (error) {
    if (completed) {
      warnAfterCommit(error);
    }
    outcome = completed ? { result: completed } : { error };
  }
  let cleanupError: Error | undefined;
  let requiredBackendCleanupFailed = false;
  const recordCleanupError = (error: unknown) => {
    recordAgentCleanupFailure();
    cleanupError ??= error instanceof Error ? error : new Error(formatErrorMessage(error));
  };
  try {
    await runCliCleanup(
      runParams,
      "cli-backend-release",
      async () => {
        await context.preparedBackend.cleanup?.();
      },
      "required",
    );
  } catch (error) {
    requiredBackendCleanupFailed = true;
    recordCleanupError(error);
  }
  const preserveRequiredCleanupStop = (error: unknown) =>
    requiredBackendCleanupFailed ? preserveCliRequiredCleanupStop(error) : error;
  if (runParams.cleanupCliLiveSessionOnRunEnd === true) {
    try {
      const { closeCliLiveSession } = await import("./cli-live-session-registry.js");
      await closeCliLiveSession(context, "restart");
    } catch (error) {
      recordCleanupError(error);
    }
  }
  try {
    await retireCliRunMcpRuntime(runParams, recordCleanupError);
  } catch (error) {
    recordCleanupError(error);
  }
  const delivered = "result" in outcome && hasCompletedSourceReplyDeliveryEvidence(outcome.result);
  if (cleanupError) {
    if (completed || "error" in outcome || delivered) {
      log.warn(`cli run cleanup failed after completion: ${formatErrorMessage(cleanupError)}`);
    } else {
      diagnosticLifecycle?.setPhase("cleanup");
    }
  }
  try {
    runParams.assertCurrent?.();
    if (context.effectiveAuthProfileId && context.authProfileStore) {
      const profileId = context.effectiveAuthProfileId;
      const authProfileStore = context.authProfileStore;
      const terminal: Parameters<typeof settleCliAuthProfile>[0]["terminal"] | undefined =
        "error" in outcome
          ? {
              outcome: "failure",
              error: outcome.error,
              config: runParams.config,
              runId: runParams.runId,
              modelId: context.modelId,
            }
          : outcome.result.meta.executionTrace?.attempts?.at(-1)?.result === "success"
            ? { outcome: "success", modelId: context.modelId }
            : undefined;
      if (terminal) {
        await settleCliAuthProfile({
          store: authProfileStore,
          profileId,
          provider: authProfileStore.profiles[profileId]?.provider ?? runParams.provider,
          agentDir: context.agentDir,
          terminal,
        });
      }
    }
  } catch (error) {
    if (!completed) {
      throw preserveRequiredCleanupStop(error);
    }
    warnAfterCommit(error);
  }
  if ("error" in outcome) {
    throw preserveRequiredCleanupStop(
      outcome.error instanceof Error ? outcome.error : new Error(formatErrorMessage(outcome.error)),
    );
  }
  if (cleanupError && !completed && !delivered) {
    throw cleanupError;
  }
  return outcome.result;
}

function buildCliExecutionMetadata(
  context: PreparedCliRunContext,
  attempt: Pick<
    NonNullable<NonNullable<EmbeddedAgentRunResult["meta"]["executionTrace"]>["attempts"]>[number],
    "result" | "reason"
  >,
): Pick<EmbeddedAgentRunResult["meta"], "executionTrace" | "requestShaping"> {
  return {
    executionTrace: {
      winnerProvider: context.params.provider,
      winnerModel: context.modelId,
      attempts: [{ provider: context.params.provider, model: context.modelId, ...attempt }],
      fallbackUsed: false,
      runner: "cli",
    },
    requestShaping: {
      ...(context.params.thinkLevel ? { thinking: context.params.thinkLevel } : {}),
      ...(context.effectiveAuthProfileId ? { authMode: "auth-profile" } : {}),
    },
  };
}

export function buildBlockedCliRunResult(params: {
  message: string;
  context: PreparedCliRunContext;
  preparedContextAgentMeta: { contextTokens?: number };
  sessionBindingDisabled: boolean;
}): EmbeddedAgentRunResult {
  const { context, message, preparedContextAgentMeta, sessionBindingDisabled } = params;
  const runParams = context.params;
  return {
    payloads: [{ text: message, isError: true }],
    meta: {
      durationMs: Date.now() - context.started,
      finalAssistantVisibleText: message,
      finalAssistantRawText: message,
      livenessState: "blocked",
      providerStarted: false,
      terminalReply: sanitizeAgentRunTerminalReply(message),
      error: {
        kind: "hook_block",
        message,
      },
      systemPromptReport: context.systemPromptReport,
      ...buildCliExecutionMetadata(context, {
        result: "error",
        reason: "before_agent_run blocked the run",
      }),
      completion: {
        finishReason: "blocked",
        stopReason: "blocked",
        refusal: true,
      },
      agentMeta: {
        sessionId: runParams.sessionId ?? "",
        provider: runParams.modelProvider ?? runParams.provider,
        model: context.modelId,
        ...preparedContextAgentMeta,
        ...(sessionBindingDisabled ? { clearCliSessionBinding: true } : {}),
      },
    },
  };
}

export function buildCliDeliveredFailure(params: {
  error: unknown;
  evidence: NonNullable<
    ReturnType<typeof import("./delivery-evidence.js").getCliMessagingDeliveryEvidence>
  >;
  context: PreparedCliRunContext;
  preparedContextAgentMeta: { contextTokens?: number };
  sessionBindingDisabled: boolean;
  reusableCliSessionId?: string;
  bindingReplacedDuringRun?: boolean;
}): EmbeddedAgentRunResult {
  const {
    context,
    error,
    evidence,
    preparedContextAgentMeta,
    reusableCliSessionId,
    sessionBindingDisabled,
  } = params;
  const runParams = context.params;
  const message = formatErrorMessage(error);
  const { payloads } = resolveCliSourceReplyMirror({
    evidence,
    runParams,
    modelId: context.modelId,
  });
  const visiblePayloads =
    payloads.length > 0
      ? payloads
      : resolveExplicitFinalSourceReplyDeliveryEvidence(evidence) === false &&
          shouldDeliverMissingReplyNotice(runParams)
        ? [createMissingReplyNotice()]
        : undefined;
  const terminalReply = sanitizeAgentRunTerminalReply(
    resolveExplicitFinalSourceReplyDeliveryEvidence(evidence) === true &&
      hasCompletedSourceReplyDeliveryEvidence(evidence)
      ? payloads.map((payload) => payload.text ?? "").join("\n\n")
      : "",
  );
  return {
    ...(visiblePayloads ? { payloads: visiblePayloads } : {}),
    meta: {
      durationMs: Date.now() - context.started,
      systemPromptReport: context.systemPromptReport,
      terminalReply,
      providerStarted: true,
      stopReason: "error",
      error: { kind: "incomplete_turn", message, fallbackSafe: false },
      ...buildCliExecutionMetadata(context, { result: "error", reason: message }),
      completion: {
        finishReason: "error",
        stopReason: "error",
        refusal: false,
      },
      agentMeta: {
        sessionId: "",
        provider: runParams.modelProvider ?? runParams.provider,
        model: context.modelId,
        ...preparedContextAgentMeta,
        ...(sessionBindingDisabled ||
        shouldClearFailedCliSessionBinding({
          error,
          binding: reusableCliSessionId ? { sessionId: reusableCliSessionId } : undefined,
          bindingReplacedDuringRun: params.bindingReplacedDuringRun,
        })
          ? { clearCliSessionBinding: true }
          : {}),
      },
    },
    ...projectCliMessagingDeliveryEvidence(evidence),
    didSendViaMessagingTool: true,
  };
}

function resolveCliPayloadTranscriptSource(
  output: CliOutput,
  prepared: ReturnType<typeof prepareCliRunTerminalReply>,
  sources: CliAssistantTranscriptSources | undefined,
  index: number,
) {
  if (!sources) {
    return undefined;
  }
  const partIndex = prepared.sourcePartIndex ?? index;
  const source = output.replySources?.parts[partIndex];
  let rows: TranscriptEntryAnchor[] = [];
  let primary: TranscriptEntryAnchor | undefined;
  if (sources.unkeyed?.kind === "aggregate") {
    primary = sources.unkeyed.anchor;
    rows = [primary];
  } else if (source && "nativeReplyIds" in source) {
    rows = source.nativeReplyIds.flatMap((id) => sources.native.get(id) ?? []);
    primary = sources.native.get(source.primaryNativeReplyId);
  } else if (
    source &&
    "unkeyed" in source &&
    sources.unkeyed?.kind === "terminal" &&
    partIndex === (output.replySources ? output.replySources.parts.length - 1 : undefined)
  ) {
    primary = sources.unkeyed.anchor;
    rows = [primary];
  }
  if (!rows.length) {
    return undefined;
  }
  return {
    idempotencyKey: primary?.idempotencyKey,
    source: {
      ...(primary ? { committedMessageId: primary.entryId } : {}),
      ...(rows.length > 1 || !primary
        ? { committedMessageIds: rows.map((row) => row.entryId) }
        : {}),
    },
  };
}

export function buildCliRunResult(params: {
  context: PreparedCliRunContext;
  output: CliOutput;
  preparedReply: ReturnType<typeof prepareCliRunTerminalReply>;
  effectiveCliSessionId?: string;
  bindingFlushOk?: boolean;
  assistantTranscriptOwned?: boolean;
  assistantTranscriptIdempotencyKey?: string;
  assistantTranscriptSources?: CliAssistantTranscriptSources;
  usedHistoryPrompt: boolean;
  userTurnHandled: boolean;
  sessionBindingDisabled: boolean;
  preparedContextAgentMeta: Pick<EmbeddedAgentMeta, "contextTokens" | "costUsd" | "cliUsageWrite">;
}): EmbeddedAgentRunResult {
  const {
    assistantTranscriptOwned,
    assistantTranscriptIdempotencyKey,
    assistantTranscriptSources,
    bindingFlushOk,
    context,
    effectiveCliSessionId,
    output,
    preparedContextAgentMeta,
    preparedReply,
    sessionBindingDisabled,
    usedHistoryPrompt,
    userTurnHandled,
  } = params;
  const runParams = context.params;
  const requestedAccessProgram =
    runParams.cyberAccessProgram ??
    runParams.sessionEntry?.cyberAccessProgram ??
    resolveConfiguredCyberAccessProgram({
      config: runParams.config,
      provider: runParams.modelProvider ?? runParams.provider,
      modelId: context.modelId,
      agentId: runParams.agentId,
    });
  const accessProgram = resolveCyberAccessProgramForProvider(
    requestedAccessProgram,
    runParams.modelProvider ?? runParams.provider,
  ).program;
  const compatibleAccessProgram = resolveCompatibleCyberAccessProgram(["standard"], accessProgram);
  const rawText = output.rawText ?? output.text;
  const rawFinalText = output.rawFinalText;
  const { sourceReplyMirror } = preparedReply;
  const text = preparedReply.text;
  const finalAssistantVisibleText = preparedReply.finalMessageText ?? text;
  const payloads =
    sourceReplyMirror.payloads.length > 0
      ? sourceReplyMirror.payloads
      : shouldSuppressCliAutomaticFinal(output, runParams, sourceReplyMirror.delivered)
        ? undefined
        : text
          ? (preparedReply.textParts ?? [text]).flatMap((partText, assistantMessageIndex) => {
              const transcript = resolveCliPayloadTranscriptSource(
                output,
                preparedReply,
                assistantTranscriptSources,
                assistantMessageIndex,
              );
              const key = transcript?.idempotencyKey ?? assistantTranscriptIdempotencyKey;
              const partIndex = preparedReply.sourcePartIndex ?? assistantMessageIndex;
              return !partText
                ? []
                : assistantTranscriptOwned || output.textParts || transcript
                  ? setReplyPayloadMetadata(
                      { text: partText },
                      {
                        ...(output.textParts ? { assistantMessageIndex: partIndex } : {}),
                        ...(assistantTranscriptOwned || transcript
                          ? { assistantTranscriptOwned: true }
                          : {}),
                        ...(key ? { assistantTranscriptIdempotencyKey: key } : {}),
                        ...(transcript ? { assistantTranscriptSource: transcript.source } : {}),
                      },
                    )
                  : { text: partText };
            })
          : undefined;
  const payloadsWithToolMedia = mergeAttemptToolMediaPayloads({
    payloads,
    toolMediaUrls: output.toolMediaUrls,
    toolAudioAsVoice: output.toolAudioAsVoice,
    toolTrustedLocalMedia: output.toolTrustedLocalMedia,
    sourceReplyDeliveryMode: runParams.sourceReplyDeliveryMode,
  });
  for (const payload of payloadsWithToolMedia ?? []) {
    if (getReplyPayloadMetadata(payload)?.assistantTranscriptSource) {
      setReplyPayloadMetadata(payload, {
        assistantTranscriptStructuredMediaUrls: [
          ...(payload.mediaUrls ?? []),
          ...(payload.mediaUrl && !payload.mediaUrls?.includes(payload.mediaUrl)
            ? [payload.mediaUrl]
            : []),
        ],
      });
    }
  }
  const replyExpectation = resolveReplyExpectation(runParams);
  const payloadsForVisibleCompletion = filterAgentRunTerminalPayloadsForPresentation({
    payloads: payloadsWithToolMedia,
  });
  const unflushed = !sessionBindingDisabled && effectiveCliSessionId && bindingFlushOk === false;
  const terminalInterruption = output.terminalInterruption;
  const cliSessionBindingCleared =
    sessionBindingDisabled ||
    unflushed ||
    shouldClearInterruptedCliSessionBinding({
      interrupted: terminalInterruption !== undefined,
      bindingReplacedDuringRun:
        effectiveCliSessionId !== resolveCliSessionId(context.reusableCliSession),
    });
  const persistedCliSessionId = cliSessionBindingCleared ? undefined : effectiveCliSessionId;
  const createdReseedReceipt = persistedCliSessionId
    ? buildCliReseedReceipt({ runParams, output, usedHistoryPrompt, userTurnHandled })
    : undefined;
  const preservedReseedReceipt =
    runParams.cliSessionBinding && persistedCliSessionId === runParams.cliSessionBinding.sessionId
      ? runParams.cliSessionBinding.reseedReceipt
      : undefined;
  const reseedReceipt = createdReseedReceipt ?? preservedReseedReceipt;
  const agentSessionId =
    terminalInterruption || unflushed
      ? ""
      : sessionBindingDisabled
        ? (runParams.sessionId ?? "")
        : (effectiveCliSessionId ?? runParams.sessionId ?? "");
  const yielded = output.yielded === true;
  const authoredSilenceRequiresResult =
    !terminalInterruption &&
    !yielded &&
    preparedReply.terminalReply.disposition === "silent" &&
    !hasAcceptedSessionSpawn(output.acceptedSessionSpawns) &&
    !hasVisibleOutboundDeliveryEvidence(output) &&
    resolveReplyCompletion(replyExpectation, "silent").outcome === "missing";
  const presentationHiddenRequiredReply =
    !terminalInterruption &&
    !yielded &&
    !hasCompletionMessageSessionSpawn(output.acceptedSessionSpawns) &&
    !hasCompletedSourceReplyDeliveryEvidence(output) &&
    (payloadsWithToolMedia?.length ?? 0) > 0 &&
    (payloadsForVisibleCompletion?.length ?? 0) === 0 &&
    resolveReplyCompletion(replyExpectation, "empty").outcome === "missing";
  const requiredReplyIncomplete = presentationHiddenRequiredReply || authoredSilenceRequiresResult;
  const stopReason = requiredReplyIncomplete
    ? "error"
    : (terminalInterruption?.reason ?? (yielded ? "end_turn" : "completed"));
  const resultPayloads = presentationHiddenRequiredReply
    ? shouldDeliverMissingReplyNotice(runParams)
      ? [createMissingReplyNotice()]
      : undefined
    : payloadsWithToolMedia;

  try {
    if (!terminalInterruption && runParams.onSuccessfulAuthBinding) {
      runParams.assertCurrent?.();
      runParams.onSuccessfulAuthBinding({
        ...(context.effectiveAuthProfileId
          ? { authProfileId: context.effectiveAuthProfileId }
          : {}),
        ...(context.authBindingFingerprint
          ? { authFingerprint: context.authBindingFingerprint }
          : {}),
        ...(!context.authBindingFingerprint && context.runtimeOwnerFingerprint
          ? {
              runtimeOwnerFingerprint: context.runtimeOwnerFingerprint,
              runtimeOwnerKind: "cli-runtime" as const,
              runtimeOwnerId: context.backendResolved.id,
            }
          : {}),
        ...(context.runtimeArtifactFingerprint
          ? {
              runtimeArtifactFingerprint: context.runtimeArtifactFingerprint,
              runtimeArtifactId: context.backendResolved.id,
            }
          : {}),
        ...(context.authBindingSkipsLocalCredential ? { skipLocalCredential: true } : {}),
      });
    }
  } catch (error) {
    if (!assistantTranscriptIdempotencyKey || terminalInterruption || yielded) {
      throw error;
    }
    log.warn(
      `CLI run ${runParams.runId} auth binding notification failed after final reply commit: ${formatErrorMessage(error)}`,
    );
  }

  const cliSessionBinding =
    persistedCliSessionId &&
    (runParams.controlOperation !== "compact" || output.resumeCheckpointId !== undefined)
      ? buildCliSessionBinding(context, persistedCliSessionId, output, reseedReceipt)
      : undefined;
  return {
    payloads: resultPayloads,
    meta: {
      durationMs: Date.now() - context.started,
      ...(output.finalPromptText ? { finalPromptText: output.finalPromptText } : {}),
      ...(!requiredReplyIncomplete && finalAssistantVisibleText
        ? { finalAssistantVisibleText }
        : {}),
      ...(rawText ? { finalAssistantRawText: rawText } : {}),
      terminalReply: requiredReplyIncomplete
        ? { disposition: "empty" as const }
        : preparedReply.terminalReply,
      terminalReplyExpectation: replyExpectation,
      ...(rawFinalText !== undefined && rawFinalText !== rawText
        ? { finalAssistantMessageRawText: rawFinalText }
        : {}),
      systemPromptReport: context.systemPromptReport,
      ...(requiredReplyIncomplete
        ? { stopReason }
        : terminalInterruption
          ? {
              aborted: true,
              providerStarted: true,
              stopReason,
              ...(terminalInterruption.reason === "timeout"
                ? { timeoutPhase: "provider" as const }
                : {}),
            }
          : yielded
            ? { yielded: true, livenessState: "paused" as const, stopReason }
            : {}),
      ...(output.yieldAcknowledgment ? { yieldAcknowledgment: output.yieldAcknowledgment } : {}),
      ...buildCliExecutionMetadata(context, {
        result: requiredReplyIncomplete ? "error" : (terminalInterruption?.reason ?? "success"),
        ...(requiredReplyIncomplete
          ? { reason: MISSING_REPLY_NOTICE_TEXT }
          : terminalInterruption
            ? { reason: formatCliTerminalInterruption(terminalInterruption) }
            : {}),
      }),
      completion: {
        finishReason: requiredReplyIncomplete
          ? "error"
          : (terminalInterruption?.reason ?? (yielded ? "end_turn" : "stop")),
        stopReason,
        refusal: false,
      },
      ...(requiredReplyIncomplete
        ? {
            error: {
              kind: "incomplete_turn" as const,
              message: MISSING_REPLY_NOTICE_TEXT,
              fallbackSafe: false,
            },
          }
        : {}),
      ...(output.toolSummary ? { toolSummary: output.toolSummary } : {}),
      providerStarted: true,
      agentMeta: {
        sessionId: agentSessionId,
        provider: runParams.modelProvider ?? runParams.provider,
        model: context.modelId,
        ...(requestedAccessProgram !== undefined &&
        compatibleAccessProgram !== undefined &&
        compatibleAccessProgram !== requestedAccessProgram
          ? {
              cyberAccessProgramFallback: {
                previous: requestedAccessProgram,
                program: compatibleAccessProgram,
              },
            }
          : {}),
        ...(runParams.modelRoutingProvenance?.stage !== "fallback" &&
        (runParams.cyberAccessProgram !== undefined ||
          runParams.sessionEntry?.cyberAccessProgram !== undefined) &&
        accessProgram !== undefined &&
        compatibleAccessProgram !== undefined &&
        compatibleAccessProgram !== accessProgram
          ? {
              cyberAccessProgram: compatibleAccessProgram,
              cyberAccessProgramRepair: {
                previous: accessProgram,
                program: compatibleAccessProgram,
              },
            }
          : {}),
        ...preparedContextAgentMeta,
        usage: output.usage,
        ...(output.usage ? { lastCallUsage: output.usage } : {}),
        ...(output.diagnosticUsage ? { diagnosticUsage: output.diagnosticUsage } : {}),
        ...output.nativeCompaction,
        ...(cliSessionBinding ? { cliSessionBinding } : {}),
        ...(cliSessionBindingCleared ? { clearCliSessionBinding: true } : {}),
      },
    },
    ...projectCliMessagingDeliveryEvidence(output),
    ...(output.acceptedSessionSpawns?.length
      ? { acceptedSessionSpawns: output.acceptedSessionSpawns }
      : {}),
    ...(output.latestMcpConnectAction
      ? { latestMcpConnectAction: output.latestMcpConnectAction }
      : {}),
    ...(output.successfulCronAdds ? { successfulCronAdds: output.successfulCronAdds } : {}),
  };
}
