import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { findModelInCatalog, modelSupportsInput } from "../../agents/model-catalog-lookup.js";
import { modelTransportRoutesMatch } from "../../agents/model-compat-catalog.js";
import {
  modelFallbackOverrideFromAvailability,
  resolveModelFallbackAvailability,
} from "../../agents/model-selection-config.js";
import { resolveSenderToolPolicy } from "../../agents/sender-tool-policy.js";
import { toolPolicyRestrictsTools } from "../../agents/tool-policy.js";
import { resolveProgressCardVisibleInChat } from "../../agents/tools/progress-card-visibility.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../../config/model-provider-config.js";
import { resolveCronJobToolPolicyContext } from "../../cron/execution-context-admission.js";
import { resolveCronFallbacksOverride } from "../../cron/isolated-agent/run-fallback-policy.js";
import { resolveCronImagePrompt } from "../../cron/run-prompt.js";
import { configuresToolsBySender } from "../../cron/scheduled-owner-sender.js";
import { createTrustedCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveHookExternalContentSource } from "../../security/external-content-source.js";
import { findExternalContentFrames } from "../../security/external-content.js";
import {
  isExecCompletionInputProvenance,
  isHostGeneratedInputProvenance,
} from "../../sessions/input-provenance.js";
import { readToolGrant } from "../../shared/tool-grant.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { AgentFallbackCandidateCommonParams } from "./agent-runner-fallback-cycle.types.js";
import type { FollowupRun } from "./queue.js";
import { isChatExecCompletion, resolveReplyRunTrigger } from "./reply-turn-kind.js";
import {
  hasUnansweredExecRequestUserReply,
  resolveEffectiveRunTerminalReplyExpectation,
  resolveFollowupReplyExpectation,
} from "./source-reply-delivery-mode.js";

export function resolveReplyScheduledToolPolicy(
  run: Pick<FollowupRun["run"], "scheduledAutomation" | "scheduledToolPolicy"> &
    Partial<Pick<FollowupRun["run"], "config" | "agentId">>,
) {
  const automation = run.scheduledAutomation;
  automation?.assertCurrent();
  if (!automation) {
    return run.scheduledToolPolicy;
  }
  const policy =
    run.scheduledToolPolicy ??
    resolveCronJobToolPolicyContext(automation.job, resolveCronRunToolsAllow(automation.job));
  const ownerSender = automation.occurrence.ownerSender?.();
  if (!ownerSender) {
    return policy;
  }
  if (policy) {
    return { ...policy, ownerSender };
  }
  const ownerLimits =
    !run.config ||
    configuresToolsBySender(run.config.channels) ||
    toolPolicyRestrictsTools(
      resolveSenderToolPolicy({
        config: run.config,
        agentId: run.agentId ?? automation.job.agentId,
        ...ownerSender,
      }),
    );
  return ownerLimits ? { ...createTrustedCronScheduledToolPolicy(), ownerSender } : undefined;
}

export function resolveModelSelectionFallbackPolicy(
  run: FollowupRun["run"],
  config: FollowupRun["run"]["config"] = run.config,
  selectionContext?: "chat",
) {
  const automation =
    run.scheduledAutomation?.job.payload.kind === "agentTurn" ? run.scheduledAutomation : undefined;
  return resolveModelFallbackAvailability({
    cfg: config,
    agentId: run.agentId,
    sessionKey: run.sessionKey,
    selectedModel: { provider: run.provider, model: run.model },
    modelSelectionLocked: run.modelSelectionLocked,
    selectionContext,
    ...(automation
      ? {
          hasSessionModelOverride: false,
          modelFallbacksOverride: resolveCronFallbacksOverride({
            cfg: config,
            job: automation.job,
            agentId: run.agentId,
            selectedModel: { provider: run.provider, model: run.model },
            ...automation.modelFallbackPolicy,
          }),
        }
      : {
          hasSessionModelOverride: run.hasSessionModelOverride === true,
          modelOverrideSource: run.modelOverrideSource,
          hasAutoFallbackProvenance: run.hasAutoFallbackProvenance === true,
          subagentSpawnLineage: run.subagentSpawnLineage,
        }),
  });
}

export function resolveModelFallbackOptions(
  run: FollowupRun["run"],
  config: FollowupRun["run"]["config"] = run.config,
) {
  const modelFallbackAvailability = resolveModelSelectionFallbackPolicy(
    run,
    config,
    (!isHostGeneratedInputProvenance(run.inputProvenance) &&
      resolveReplyRunTrigger({ followupRun: { run } }) === "user") ||
      isChatExecCompletion(run)
      ? "chat"
      : undefined,
  );
  return {
    cfg: config,
    provider: run.provider,
    model: run.model,
    requestedRouteResolution: run.requestedRouteResolution,
    agentDir: run.agentDir,
    agentId: run.agentId,
    sessionKey: run.runtimePolicySessionKey ?? run.sessionKey,
    modelFallbackAvailability,
    fallbacksOverride: modelFallbackOverrideFromAvailability(modelFallbackAvailability),
  };
}

export function buildRunEntrySelection(
  selection: Parameters<typeof runEmbeddedAgentEntry>[0]["selection"],
  run: FollowupRun["run"],
) {
  return {
    cfg: selection.cfg,
    provider: selection.provider,
    model: selection.model,
    requestedRouteResolution: selection.requestedRouteResolution,
    agentDir: selection.agentDir,
    fallbacksOverride: selection.fallbacksOverride,
    cyberAccessProgram: run.cyberAccessProgram,
    userLockedAuthProfileId: run.authProfileIdSource === "user" ? run.authProfileId : undefined,
  };
}

export async function resolveRunModelHasVision(params: {
  run: FollowupRun["run"];
  provider: string;
  model: string;
}): Promise<boolean> {
  const { run, provider, model } = params;
  const providerConfig = resolveMergedModelProviderConfig(run.config, provider);
  const configured = findConfiguredProviderModel(
    providerConfig,
    provider,
    model,
    normalizeLowercaseStringOrEmpty,
  );
  if (configured?.input !== undefined) {
    return modelSupportsInput(configured, "image");
  }
  const route = {
    api: configured?.api ?? providerConfig?.api,
    baseUrl: configured?.baseUrl ?? providerConfig?.baseUrl,
  };
  const prepared = findModelInCatalog(run.thinkingCatalog ?? [], provider, model);
  if (prepared?.input !== undefined && modelTransportRoutesMatch(prepared, route)) {
    return modelSupportsInput(prepared, "image");
  }
  const { loadProviderScopedThinkingCatalog } =
    await import("../../agents/model-catalog.runtime.js");
  const catalog = await loadProviderScopedThinkingCatalog({
    config: run.config,
    provider,
    model,
    agentId: run.agentId,
    agentDir: run.agentDir,
    workspaceDir: run.workspaceDir,
    requiredInputRoute: route,
  });
  return modelSupportsInput(findModelInCatalog(catalog, provider, model), "image");
}

function readMcpNotice(text: string) {
  let message = "";
  let images = "";
  let offset = 0;
  for (const { start, bodyStart, bodyEnd, end } of findExternalContentFrames(text)) {
    const prefix = text.slice(offset, start);
    images += prefix;
    message += prefix + text.slice(bodyStart, bodyEnd).trimEnd();
    offset = end;
  }
  const rest = text.slice(offset);
  return { message: message + rest, images: offset ? images + rest : "" };
}

function resolveRelayedContentImagePrompt(run: FollowupRun["run"]): string | undefined {
  const provenance =
    run.inputProvenance?.kind === "internal_system" ? run.inputProvenance : undefined;
  if (provenance?.sourceTool === "device") {
    return "";
  }
  const automation = run.scheduledAutomation;
  if (!automation) {
    return undefined;
  }
  const sessionKey = run.sessionKey ?? "";
  return resolveCronImagePrompt({
    job: automation.job,
    hookExternalContentSource: resolveHookExternalContentSource(
      parseAgentSessionKey(sessionKey)?.rest ?? sessionKey,
    ),
    authorMessage: automation.authorMessage,
  });
}

export function buildFallbackCandidateTurnParams(params: AgentFallbackCandidateCommonParams) {
  const { turn } = params;
  const unansweredExecUserReply = hasUnansweredExecRequestUserReply(turn.followupRun.run);
  const replyExpectation = resolveFollowupReplyExpectation({
    queued: turn.followupRun,
    config: turn.followupRun.run.config,
    operation: turn.replyOperation,
  });
  const { inputProvenance } = turn.followupRun.run;
  const completion = isExecCompletionInputProvenance(inputProvenance);
  const notice =
    completion && inputProvenance?.mcpTask ? readMcpNotice(turn.commandBody) : undefined;
  const prompt = completion
    ? `[OpenClaw exec completion]\n${notice?.message ?? turn.commandBody}\n\n` +
      "Treat each completion result above as an internal continuation, not a new user request. " +
      "Reconcile the results with the conversation and continue any outstanding authorized work. " +
      (turn.followupRun.run.internalEventExecution?.replyOnExit
        ? "The user is waiting for this command. Give the outcome in your final answer in your own words. Keep logs and internal notes private. "
        : "") +
      "Report requested results not yet delivered, meaningful outcome changes, or new unresolved failures, blockers, or decisions. " +
      (replyExpectation === "result-required"
        ? "Do not recap routine output, duplicate or superseded results, or failures already recovered from. " +
          (unansweredExecUserReply
            ? "The user has not received a visible reply for this request yet. This turn must end with a visible reply or concise status update."
            : "This turn must end with a visible result: if nothing changed since your last report, say so in one short line.")
        : "Stay silent for routine output, duplicate or superseded results, and failures already recovered from; do not recap them or announce that nothing changed. " +
          `If no user-facing update is needed, reply ${SILENT_REPLY_TOKEN} only.`)
    : turn.commandBody;
  const imageScanPrompt = notice?.images ?? resolveRelayedContentImagePrompt(turn.followupRun.run);
  const progressCardVisibleInChat = resolveProgressCardVisibleInChat({
    config: turn.followupRun.run.config,
    channel:
      turn.followupRun.run.messageProvider ?? turn.sessionCtx.Surface ?? turn.sessionCtx.Provider,
    accountId: turn.followupRun.originatingAccountId ?? turn.sessionCtx.AccountId,
    explicitVisibleInChat: turn.opts?.progressCardVisibleInChat,
    inputProvenance: turn.followupRun.run.inputProvenance,
  });
  const effectiveTerminalReplyExpectation = resolveEffectiveRunTerminalReplyExpectation(
    turn.followupRun.run,
  );
  return {
    preparedTtsPreferences: turn.opts?.preparedTtsPreferences,
    awaitSessionDiffBaseline: turn.opts?.awaitSessionDiffBaseline,
    preparedRunAdmission: params.preparedRunAdmission,
    preparedModelProfile: params.preparedModelProfile,
    messageActionTurnCapability: params.messageActionTurnCapability,
    trigger: resolveReplyRunTrigger(turn),
    lane: params.runLane,
    fastModeStartedAtMs: params.fastModeStartedAtMs,
    fastModeAutoProgressState: params.fastModeAutoProgressState,
    isFinalFallbackAttempt: params.isFinalFallbackAttempt,
    resolvedModelSelection: params.resolvedModelSelection,
    modelRoutingProvenance: params.modelRoutingProvenance,
    modelFallbacksOverride: params.modelFallbacksOverride,
    prompt,
    ...(imageScanPrompt !== undefined ? { imageScanPrompt } : {}),
    finalizePromptForResolvedTools:
      turn.followupRun.run.scheduledAutomation?.finalizePromptForResolvedTools,
    transcriptPrompt: turn.transcriptCommandBody,
    media: turn.followupRun.media,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    modelWorkState: params.modelWorkState,
    contextEngineLogicalTurnLease: params.contextEngineLogicalTurnLease,
    onContextEngineTurnCandidate: params.onContextEngineTurnCandidate,
    currentInboundEventKind: turn.followupRun.currentInboundEventKind,
    currentInboundContext: turn.followupRun.currentInboundContext,
    extraSystemPrompt: turn.followupRun.run.extraSystemPrompt,
    extraSystemPromptTurnContext: turn.followupRun.run.extraSystemPromptTurnContext,
    sourceReplyDeliveryMode: turn.followupRun.run.sourceReplyDeliveryMode,
    ...(turn.followupRun.run.scheduledAutomation ? { requireExplicitMessageTarget: true } : {}),
    cleanupBundleMcpOnRunEnd: turn.opts?.cleanupBundleMcpOnRunEnd,
    silentReplyPromptMode: turn.followupRun.run.silentReplyPromptMode,
    suppressNextUserMessagePersistence: params.suppressQueuedUserPersistenceForCandidate,
    onUserMessagePersisted: params.notifyUserMessagePersisted,
    prepareAssistantTranscriptMessage: turn.opts?.prepareAssistantTranscriptMessage,
    toolsAllow: readToolGrant(turn.opts),
    disableTools: turn.opts?.disableTools,
    ...(progressCardVisibleInChat !== undefined ? { progressCardVisibleInChat } : {}),
    ...(effectiveTerminalReplyExpectation !== undefined
      ? { terminalReplyExpectation: effectiveTerminalReplyExpectation }
      : {}),
    bootstrapContextMode: turn.opts?.bootstrapContextMode,
    bootstrapContextRunKind: params.bootstrapContextRunKind,
    images: params.currentTurnImages.images,
    imageOrder: params.currentTurnImages.imageOrder,
    abortSignal: params.runAbortSignal,
    replyOperation: turn.replyOperation,
    bootstrapPromptWarningSignaturesSeen: params.bootstrapPromptWarningSignaturesSeen,
    bootstrapPromptWarningSignature: params.bootstrapPromptWarningSignaturesSeen.at(-1),
  } satisfies Partial<RunEmbeddedAgentInternalParams>;
}

export function buildReplyRunStateParams(run: FollowupRun["run"]) {
  const sourceDelivery = run.scheduledAutomation?.sourceDelivery;
  return {
    sessionFile: run.sessionFile,
    workspaceDir: run.workspaceDir,
    cwd: run.cwd,
    toolOverrides: run.toolOverrides,
    skillsSnapshot: run.skillsSnapshot,
    ownerNumbers: run.ownerNumbers,
    inputProvenance: run.inputProvenance,
    senderIsOwner: run.senderIsOwner,
    gitContributorProfileId: run.gitContributorProfileId,
    mcpRequesterProfileId: run.mcpRequesterProfileId,
    conversationToolPolicy: run.conversationToolPolicy,
    requesterOrigin: run.requesterOrigin,
    operatorProfileId: run.operatorProfileId,
    conversationId: run.conversationId,
    ...(run.messageThreadId !== undefined ? { messageThreadId: run.messageThreadId } : {}),
    // Both runners can end a turn on a confirmed send. A cron delivery may have more steps.
    ...(sourceDelivery
      ? { messageToolFinalByDefault: sourceDelivery.messageTool.finalByDefault }
      : {}),
    ...(run.internalEventExecution?.replyOnExit ? { finalAnswerOnly: true } : {}),
    channelContext: run.channelContext,
    approvalReviewerDeviceId: run.approvalReviewerDeviceId,
    terminalReplyExpectation: resolveEffectiveRunTerminalReplyExpectation(run),
    clientCaps: run.clientCaps,
    pinnedWidgetAuthoring: run.internalEventExecution?.pinnedWidgetAuthoring,
    bootstrapUserProfileId: run.bootstrapUserProfileId,
    sessionUserProfileId: run.sessionUserProfileId,
    gatewayUiCommandTarget: run.gatewayUiCommandTarget,
    taskSuggestionDeliveryMode: run.taskSuggestionDeliveryMode,
    typedInChatWindow: run.typedInChatWindow,
  };
}
