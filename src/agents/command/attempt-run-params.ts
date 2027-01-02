import { resolveReplyExecOverrides } from "../../auto-reply/reply/get-reply-exec-overrides.js";
import {
  isSessionPersonalBootstrapTurn,
  resolveTurnPersonalProfiles,
} from "../../sessions/session-participant-input.js";
import { resolveAgentConfig } from "../agent-scope-config.js";
import type { RunEmbeddedAgentInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { resolveCommandReplyExpectation } from "../reply-completion.js";
import { emitAgentAttemptRuntimeStart } from "./attempt-callbacks.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";

export function buildCommonCommandRunParams(
  params: AgentAttemptParams,
  options: { disableTools: boolean; bootstrapPromptWarningSignaturesSeen: string[] },
) {
  const expectation = resolveCommandReplyExpectation(params);
  const presentationExpectation =
    params.opts.replyExpectation === "allow-authored-silence"
      ? resolveCommandReplyExpectation({
          ...params,
          opts: { ...params.opts, replyExpectation: undefined },
        })
      : expectation;
  const runtimePolicySessionKey = params.opts.runtimePolicySessionKey ?? params.sessionKey;
  return {
    preparedRunAdmission: params.preparedRunAdmission,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    runtimePolicySessionKey,
    sandboxSessionKey: runtimePolicySessionKey,
    sessionTarget: params.sessionTarget,
    chatType: params.sessionEntry?.chatType,
    contextWindow: params.sessionEntry?.contextWindow,
    cyberAccessProgram: params.cyberAccessProgram ?? params.sessionEntry?.cyberAccessProgram,
    agentId: params.sessionAgentId,
    trigger: "user",
    sessionFile: params.sessionFile,
    workspaceDir: params.workspaceDir,
    cwd: params.cwd,
    config: params.cfg,
    toolOverrides: params.sessionEntry?.toolOverrides,
    execOverrides: resolveReplyExecOverrides({
      sessionEntry: params.sessionEntry,
      agentExecDefaults: resolveAgentConfig(params.cfg, params.sessionAgentId)?.tools?.exec,
    }),
    modelHasVision: params.modelHasVision,
    model: params.modelOverride,
    modelRoutingProvenance: params.modelRoutingProvenance,
    ...(Object.hasOwn(params, "preparedModelProfile")
      ? { preparedModelProfile: params.preparedModelProfile }
      : {}),
    thinkLevel: params.resolvedThinkLevel,
    thinkingExplicit: params.thinkingExplicit,
    thinkingTurnExplicit: params.thinkingTurnExplicit,
    fastMode: params.fastMode,
    fastModeStartedAtMs: params.fastModeStartedAtMs,
    fastModeAutoOnSeconds: params.fastModeAutoOnSeconds,
    timeoutMs: params.timeoutMs,
    runTimeoutOverrideMs: params.runTimeoutOverrideMs,
    runId: params.runId,
    lifecycleGeneration: params.lifecycleGeneration,
    onExecutionPhase: (info) => {
      params.observeMeteredPhase?.(info.phase);
      emitAgentAttemptRuntimeStart(info, params.onAgentEvent);
    },
    lane: params.opts.lane,
    swarmExecutionLane: params.opts.swarmExecutionLane,
    extraSystemPrompt: params.opts.extraSystemPrompt,
    extraSystemPromptTurnContext: params.opts.extraSystemPromptTurnContext,
    inputProvenance: params.opts.inputProvenance,
    privateCompletion: params.opts.privateCompletion,
    skillLibraryAuthoring: params.opts.skillLibraryAuthoring,
    sourceReplyDeliveryMode: params.opts.sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: params.opts.taskSuggestionDeliveryMode,
    clientCaps: params.opts.clientCaps,
    ...resolveTurnPersonalProfiles(
      params.sessionKey,
      params.sessionEntry,
      isSessionPersonalBootstrapTurn({
        SessionKey: params.sessionKey,
        InputProvenance: params.opts.inputProvenance,
      }),
    ),
    gatewayUiCommandTarget: params.opts.gatewayUiCommandTarget,
    media: params.opts.media,
    skillsSnapshot: params.skillsSnapshot,
    streamParams: params.opts.streamParams,
    approvalReviewerDeviceId: params.opts.approvalReviewerDeviceId,
    bashElevated: params.opts.bashElevated,
    cleanupBundleMcpOnRunEnd: params.opts.cleanupBundleMcpOnRunEnd,
    oneShotCliRun: params.opts.oneShotCliRun,
    cleanupMemoryOnRunEnd: params.opts.cleanupMemoryOnRunEnd,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    prepareAssistantTranscriptMessage: params.opts.prepareAssistantTranscriptMessage,
    modelWorkState: params.modelWorkState,
    contextEngineLogicalTurnLease: params.contextEngineLogicalTurnLease,
    onContextEngineTurnCandidate: params.onContextEngineTurnCandidate,
    suppressNextUserMessagePersistence: params.suppressPromptPersistenceOnRetry === true,
    disableTools: options.disableTools,
    terminalReplyExpectation: expectation,
    missingReplyNoticeExpectation: presentationExpectation,
    silentReplyPromptMode:
      params.opts.silentReplyPromptMode ??
      (presentationExpectation === "result-required" ? "none" : undefined),
    bootstrapContextMode: params.opts.bootstrapContextMode,
    bootstrapContextRunKind: params.opts.bootstrapContextRunKind,
    bootstrapPromptWarningSignaturesSeen: options.bootstrapPromptWarningSignaturesSeen,
    bootstrapPromptWarningSignature: options.bootstrapPromptWarningSignaturesSeen.at(-1),
  } satisfies Partial<RunEmbeddedAgentInternalParams> & { runtimePolicySessionKey?: string };
}

export function publishCliStartOnExecution(params: AgentAttemptParams, assertCurrent: () => void) {
  let started: Promise<void> | undefined;
  const start = async () => {
    const signal = params.deferredLifecycle?.signal ?? params.opts.abortSignal;
    signal?.throwIfAborted();
    assertCurrent();
    await params.opts.onExecutionStarted?.();
    signal?.throwIfAborted();
    assertCurrent();
    params.emitLifecycleStart?.();
  };
  return () => (started ??= start());
}
