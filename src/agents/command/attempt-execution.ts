import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import {
  readChannelSourceTurnId,
  readChannelSourceTurnSameThreadRequired,
  setChannelSourceTurnId,
  setChannelSourceTurnSameThreadRequired,
} from "../../auto-reply/reply/source-turn-id.js";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  injectTimestamp,
  timestampOptsFromConfig,
} from "../../gateway/server-methods/agent-timestamp.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { captureReplyMessageJoinObservation } from "../../sessions/session-controller.message-join-observation.js";
import { resolveUserPath } from "../../utils.js";
import { readRunOperatorAuthority } from "../admitted-run-context.js";
import { resizeExecApprovalContinuationPrompt } from "../bash-tools.exec-approval-output.js";
import { resolveBootstrapWarningSignaturesSeen } from "../bootstrap-budget.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../cli-execution-auth.js";
import { isClaudeCliProvider } from "../cli-output-records.js";
import { hasCliLiveSession } from "../cli-runner/cli-live-session-registry.js";
import { buildCliMcpDelegationCapabilityBinding } from "../cli-runner/mcp-grant-context.js";
import { resolveCliRuntimeToolsAllow } from "../cli-runner/tool-policy.js";
import {
  clearCliSessionInStore,
  buildCliSessionForkRunParams,
  armCliSessionForkInStore,
} from "../cli-session-store.js";
import {
  getCliSessionBinding,
  resolveCliSessionClearReason,
  shouldClearFailedCliSessionBinding,
} from "../cli-session.js";
import { prepareConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { resolveConversationToolPolicies } from "../conversation-tool-policy-pipeline.js";
import { isFallbackAttempt, resolveDelegationCapability } from "../delegation-capability.js";
import { withAdmittedCliCandidate } from "../embedded-agent-runner/run-entry-cli.js";
import { resolveRunEntryCliRuntime } from "../embedded-agent-runner/run-entry-runtime.js";
import { mergeForcedEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import type { RunEmbeddedAgentInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { runEmbeddedAgent, type EmbeddedAgentRunResult } from "../embedded-agent.js";
import { resolveAvailableAgentHarnessPolicy } from "../harness/selection.js";
import { buildAgentInternalEventContext as buildEventContext } from "../internal-events.js";
import {
  getGeneratedMediaTaskIdsForSessionKey,
  hasNewGeneratedMediaTaskForSessionKey,
} from "../media-generation-activity.js";
import { resolveTurnCyberAccessProgram } from "../model-catalog-access-programs.js";
import { isCliProvider } from "../model-selection.js";
import { hasVerifiedRequesterCompletionHandoff } from "../requester-tool-policy.js";
import { buildAgentRuntimeAuthPlan } from "../runtime-plan/auth.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import {
  isSubagentAnnounceCompletionHandoff,
  isTrustedSubagentCompletionHandoffForRun,
} from "../subagents/announce/subagent-announce-handoff.js";
import { withPreparedSessionCapabilityRead } from "../subagents/spawn/subagent-session-store.js";
import { isRuntimeToolAllowed, isToolAllowedByPolicies } from "../tool-policy-match.js";
import { DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS } from "../tool-result-limits.js";
import {
  createCommandSuccessfulAuthProfileCallback,
  resolveCommandAuthProfileSelection,
  resolveHarnessAuthProfileSelection,
} from "./attempt-auth-selection.js";
import {
  adaptCompletionRelayTurnForToolSurface,
  buildClaudeCliFallbackContextPrelude,
  resolveCompletionToolPolicy,
  claudeCliSessionTranscriptHasContent,
  resolveFallbackRetryPrompt,
  rebaseExecApprovalContinuationPromptRange,
} from "./attempt-execution.helpers.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";
import { buildCommonCommandRunParams, publishCliStartOnExecution } from "./attempt-run-params.js";
import { assertSandboxedDelegatedChildNotCli } from "./attempt-sandbox-cli-admission.js";
import { buildCommandAttemptToolContext } from "./attempt-tool-context.js";

const log = createSubsystemLogger("agents/agent-command");

export async function runAgentAttempt(params: AgentAttemptParams) {
  const selectedAuthProfile = resolveCommandAuthProfileSelection(params);
  const isRawModelRun = params.opts.modelRun === true || params.opts.promptMode === "none";
  // A completion handoff relays frozen child output, so only a verified private
  // capability plus persisted requester lineage may restore its tool surface.
  const isSubagentAnnounceHandoff = isSubagentAnnounceCompletionHandoff({
    inputProvenance: params.opts.inputProvenance,
    internalEvents: params.opts.internalEvents,
  });
  const exactSubagentCompletionHandoff = isTrustedSubagentCompletionHandoffForRun({
    handoff: params.opts.trustedInternalHandoff,
    inputProvenance: params.opts.inputProvenance,
    internalEvents: params.opts.internalEvents,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    provider: params.providerOverride,
    model: params.modelOverride,
  });
  const trustedSubagentCompletionHandoff =
    exactSubagentCompletionHandoff &&
    (await withPreparedSessionCapabilityRead(() =>
      hasVerifiedRequesterCompletionHandoff({
        config: params.cfg,
        sessionKey: params.sessionKey,
        inputProvenance: params.opts.inputProvenance,
        trustedInternalHandoff: params.opts.trustedInternalHandoff,
        sessionId: params.sessionId,
        modelProvider: params.providerOverride,
        modelId: params.modelOverride,
      }),
    ));
  const trustedSubagentAnnounceHandoff =
    isSubagentAnnounceHandoff && trustedSubagentCompletionHandoff;
  const completionRequestsMessageDelivery =
    trustedSubagentAnnounceHandoff &&
    !isRawModelRun &&
    params.opts.disableMessageTool !== true &&
    messageToolOwnsVisibleReply(params.opts);
  const completionSandboxStatus = completionRequestsMessageDelivery
    ? resolveSandboxRuntimeStatus({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        classificationSessionKey: params.opts.runtimePolicySessionKey ?? params.sessionKey,
        agentId: params.sessionAgentId,
        preparedSessionEntry: params.sessionEntry ?? null,
      })
    : undefined;
  const completionCapabilityProfile = completionRequestsMessageDelivery
    ? await prepareConversationCapabilityProfile({
        config: params.cfg,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        agentId: params.sessionAgentId,
        senderId: params.runContext.senderId,
        senderName: params.runContext.senderName,
        senderUsername: params.runContext.senderUsername,
        senderE164: params.runContext.senderE164,
        modelProvider: params.providerOverride,
        modelId: params.modelOverride,
        sandboxToolPolicy: completionSandboxStatus?.sandboxed
          ? completionSandboxStatus.toolPolicy
          : undefined,
        inputProvenance: params.opts.inputProvenance,
        trustedInternalHandoff: params.opts.trustedInternalHandoff,
      })
    : undefined;
  const completionToolPolicies = completionCapabilityProfile
    ? resolveConversationToolPolicies({
        capabilityProfile: completionCapabilityProfile,
        additionalProfileAllow: ["message"],
        // The source-bound delivery grant extends restrictive allowlists only;
        // explicit denies still win at every policy layer.
        additionalPolicyAllow: ["message"],
        additionalInheritedAllow: ["message"],
      })
    : undefined;
  // Forced private delivery is not authority: retain every parent/operator cap
  // and mint only the source-bound message capability from a verified envelope.
  const completionNeedsMessageDelivery =
    completionCapabilityProfile?.policy.requesterPolicySource === "completion-handoff" &&
    completionToolPolicies !== undefined &&
    isToolAllowedByPolicies("message", Object.values(completionToolPolicies)) &&
    isRuntimeToolAllowed("message", params.opts.toolsAllow);
  const claudeCliFallbackPrelude =
    !isRawModelRun &&
    params.isFallbackRetry &&
    isClaudeCliProvider(params.originalProvider) &&
    !isClaudeCliProvider(params.providerOverride)
      ? await buildClaudeCliFallbackContextPrelude(params.sessionEntry)
      : "";
  const resolvedPrompt = resolveFallbackRetryPrompt({
    body: params.body,
    isFallbackRetry: params.isFallbackRetry,
    sessionHasHistory: params.sessionHasHistory,
    priorContextPrelude: claudeCliFallbackPrelude,
  });
  const effectivePrompt = isRawModelRun
    ? resolvedPrompt
    : annotateInterSessionPromptText(resolvedPrompt, params.opts.inputProvenance);
  const embeddedExecApprovalContinuationPromptRange = rebaseExecApprovalContinuationPromptRange({
    body: params.body,
    prompt: effectivePrompt,
    range: params.opts.execApprovalContinuationPromptRange,
  });
  const continuationTranscriptBody = params.opts.execApprovalContinuationPromptRange
    ? (params.transcriptBody ?? params.body)
    : params.transcriptBody;
  const continuationTranscriptPromptRange =
    params.opts.execApprovalContinuationTranscriptPromptRange ??
    params.opts.execApprovalContinuationPromptRange;
  const bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    params.sessionEntry?.systemPromptReport,
  );
  const requestedAgentHarnessId = isRawModelRun ? "openclaw" : undefined;
  const sessionRuntimeOverride = isRawModelRun ? undefined : params.agentHarnessRuntimeOverride;
  const { cliExecutionProvider, useCliExecution: isCliExecutionProvider } = isRawModelRun
    ? {
        cliExecutionProvider: params.providerOverride,
        useCliExecution: isCliProvider(params.providerOverride, params.cfg),
      }
    : resolveRunEntryCliRuntime({
        config: params.cfg,
        provider: params.providerOverride,
        model: params.modelOverride,
        agentId: params.sessionAgentId,
        authProfileId: selectedAuthProfile?.id,
        sessionRuntimeOverride,
        pinnedHarnessId: resolveSessionPinnedHarnessId(params.sessionEntry),
      });
  // Sandboxed delegated children never dispatch to host-executed CLI backends;
  // spawn admission checks once the child model is resolved, and this run-seam
  // guard owns the invariant for fallback candidates and post-spawn runtime
  // overrides (the CLI runs on the host while the session is reported sandboxed).
  assertSandboxedDelegatedChildNotCli({
    useCliExecution: isCliExecutionProvider,
    cliExecutionProvider,
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    sessionAgentId: params.sessionAgentId,
    sessionEntry: params.sessionEntry,
  });
  const { completionRetainsRequesterTools, runtimeToolsAllow, disableTools, cliMcpReplay } =
    resolveCompletionToolPolicy({
      run: params,
      trustedSubagentAnnounceHandoff,
      isSubagentAnnounceHandoff,
      isRawModelRun,
      isCliExecutionProvider,
      cliExecutionProvider,
      completionNeedsMessageDelivery,
    });
  const adaptedCompletionTurn = adaptCompletionRelayTurnForToolSurface({
    prompt: effectivePrompt,
    internalEvents: params.opts.internalEvents,
    isSubagentAnnounceHandoff,
    completionRetainsRequesterTools,
    completionNeedsMessageDelivery,
  });
  // Collector output is mandatory result transport, even on a narrowed tool
  // surface. The CLI grant is minted from this list and enforced exactly on the
  // loopback server, so a plugin-launched or cron-continued collector needs the
  // same forced merge the embedded runner applies before its own construction.
  const cliRuntimeToolsAllow = mergeForcedEmbeddedAttemptToolsAllow(runtimeToolsAllow, {
    forceToolNames:
      params.opts.swarmCollector && params.opts.swarmOutputSchema
        ? ["structured_output"]
        : undefined,
  });
  if (params.fallbackRuntimeState && params.fallbackRuntimeState.originRuntime === undefined) {
    params.fallbackRuntimeState.originRuntime =
      !isRawModelRun && isCliExecutionProvider ? "cli" : "embedded";
  }
  const shouldForwardImagesToEmbedded =
    !params.isFallbackRetry || params.fallbackRuntimeState?.originRuntime === "cli";
  const allowCliAuthProfileForwarding =
    isCliExecutionProvider &&
    cliBackendAcceptsAuthProfileForwarding({
      provider: cliExecutionProvider,
      config: params.cfg,
      agentId: params.sessionAgentId,
    });
  const agentHarnessPolicy = isRawModelRun
    ? ({ runtime: "openclaw", runtimeSource: "model" } as const)
    : sessionRuntimeOverride
      ? ({ runtime: sessionRuntimeOverride, runtimeSource: "model" } as const)
      : resolveAvailableAgentHarnessPolicy({
          provider: params.providerOverride,
          modelId: params.modelOverride,
          config: params.cfg,
          agentId: params.sessionAgentId,
          sessionKey: params.sessionKey ?? params.sessionId,
        });
  const harnessAuthContext = {
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    provider: params.providerOverride,
    harnessId: requestedAgentHarnessId,
    harnessRuntime: agentHarnessPolicy.runtime,
    ...(params.metadataSnapshot ? { metadataSnapshot: params.metadataSnapshot } : {}),
    providerAuthAliasesEnabled: params.pluginsEnabled,
    allowHarnessAuthProfileForwarding: !isCliExecutionProvider,
  };
  const harnessAuthSelection = await resolveHarnessAuthProfileSelection({
    ...harnessAuthContext,
    agentDir: params.agentDir,
    authProfileProvider: params.authProfileProvider,
    sessionAuthProfileId: selectedAuthProfile?.id,
    sessionAuthProfileSource: selectedAuthProfile?.source,
  });
  const runtimeAuthPlan = buildAgentRuntimeAuthPlan({
    ...harnessAuthContext,
    authProfileProvider: harnessAuthSelection.authProfileProvider,
    authProfileMode: harnessAuthSelection.authProfileMode,
    sessionAuthProfileId: harnessAuthSelection.authProfileId,
  });
  // Automatic selection needs the admitted session binding; explicit pins do not.
  const cliAuthNeedsSessionBinding =
    allowCliAuthProfileForwarding &&
    !isRawModelRun &&
    (!harnessAuthSelection.authProfileId || harnessAuthSelection.authProfileIdSource === "auto");
  const buildCliAuthContext = () => ({
    cliExecutionProvider,
    authProfileProvider: params.authProfileProvider,
    config: params.cfg,
    agentDir: params.agentDir,
    selected: harnessAuthSelection,
  });
  const authProfileId =
    allowCliAuthProfileForwarding && !cliAuthNeedsSessionBinding
      ? await resolveCliExecutionAuthProfileId(buildCliAuthContext())
      : runtimeAuthPlan.forwardedAuthProfileId;
  const embeddedAgentHarnessOverride =
    requestedAgentHarnessId ??
    sessionRuntimeOverride ??
    (agentHarnessPolicy.runtime === "openclaw" && agentHarnessPolicy.runtimeSource !== "implicit"
      ? "openclaw"
      : undefined);
  if (!isRawModelRun && isCliExecutionProvider) {
    const { runCliAgent } = await import("../cli-runner.js");
    const expectedLifecycleRevision = params.sessionEntry?.lifecycleRevision;
    return withAdmittedCliCandidate(
      {
        claim: {
          sessionId: params.sessionId,
          sessionKey: params.sessionKey ?? params.sessionId,
          agentId: params.sessionAgentId,
          runId: params.runId,
        },
        admission: {
          preparedRunAdmission: params.preparedRunAdmission,
          lifecycleGeneration: params.lifecycleGeneration,
          isFinalFallbackAttempt: params.isFinalFallbackAttempt,
          abortSignal: params.deferredLifecycle?.signal ?? params.opts.abortSignal,
          trigger: "user",
          inputProvenance: params.opts.inputProvenance,
        },
        provider: cliExecutionProvider,
        sessionTarget:
          params.sessionKey && params.storePath
            ? {
                agentId: params.sessionAgentId,
                sessionId: params.sessionId,
                sessionKey: params.sessionKey,
                storePath: params.storePath,
              }
            : undefined,
        expectedLifecycleRevision,
        readMode: "writable",
        getSessionEntry: () => params.sessionEntry,
        classifyResult: params.classifyResult,
        onCompactionAccounting: params.onCompactionAccounting,
      },
      async (turn) => {
        const { sessionEntry, cliSessionBinding, assertSettlementCurrent, settleResult } = turn;
        const accessProgram = resolveTurnCyberAccessProgram({
          program: params.cyberAccessProgram ?? sessionEntry?.cyberAccessProgram,
          provider: params.providerOverride,
          model: params.modelOverride,
          noticeScope: `log:${params.sessionKey ?? params.sessionId}`,
          notify: (notice) => log.info(notice),
        });
        if (accessProgram !== undefined && accessProgram !== "standard") {
          throw new Error(
            "Daybreak access is unsupported by this CLI runtime. Select Standard or use the OpenClaw or native Codex runtime.",
          );
        }
        params.sessionEntry = sessionEntry;
        const cliAuthProfileId = cliAuthNeedsSessionBinding
          ? await resolveCliExecutionAuthProfileId({
              ...buildCliAuthContext(),
              sessionBinding: cliSessionBinding,
            })
          : authProfileId;
        const diagnosticOwner = params.deferredLifecycle?.handoffToCli();
        const cliProcessCwd = params.cwd ? resolveUserPath(params.cwd) : params.workspaceDir;
        const cliContinuationBody = params.opts.execApprovalContinuationPromptRange
          ? resizeExecApprovalContinuationPrompt({
              prompt: params.body,
              range: params.opts.execApprovalContinuationPromptRange,
              maxOutputUtf16Units: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
            })
          : params.body;
        const cliResolvedPrompt = params.opts.execApprovalContinuationPromptRange
          ? resolveFallbackRetryPrompt({
              body: cliContinuationBody,
              isFallbackRetry: params.isFallbackRetry,
              sessionHasHistory: params.sessionHasHistory,
              priorContextPrelude: claudeCliFallbackPrelude,
            })
          : resolvedPrompt;
        const cliEffectivePrompt = params.opts.execApprovalContinuationPromptRange
          ? adaptCompletionRelayTurnForToolSurface({
              prompt: annotateInterSessionPromptText(cliResolvedPrompt, params.opts.inputProvenance),
              isSubagentAnnounceHandoff,
              completionRetainsRequesterTools,
              completionNeedsMessageDelivery,
            }).prompt
          : adaptedCompletionTurn.prompt;
        const cliTranscriptPrompt =
          continuationTranscriptBody === undefined || !continuationTranscriptPromptRange
            ? continuationTranscriptBody
            : resizeExecApprovalContinuationPrompt({
                prompt: continuationTranscriptBody,
                range: continuationTranscriptPromptRange,
                maxOutputUtf16Units: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
              });
        params.userTurnTranscriptRecorder?.replaceTextBeforePersistence?.(
          cliTranscriptPrompt ?? cliContinuationBody,
        );
        const cliPrompt =
          params.opts.inputProvenance?.kind === "inter_session"
            ? cliEffectivePrompt
            : injectTimestamp(
                cliEffectivePrompt,
                timestampOptsFromConfig(params.cfg, params.userTurnTranscriptRecorder?.message),
              );
        const mutableCliSessionStore =
          params.sessionKey && params.sessionStore && params.storePath
            ? {
                agentId: params.sessionAgentId,
                sessionKey: params.sessionKey,
                sessionStore: params.sessionStore,
                storePath: params.storePath,
                expectedSessionId: params.sessionId,
                assertCommitAllowed: assertSettlementCurrent,
              }
            : undefined;
        const applyBindingUpdate = (entry: AgentAttemptParams["sessionEntry"]) => {
          params.sessionEntry = entry ?? params.sessionEntry;
          return Boolean(entry);
        };
        const clearCliBinding = async (expectedCliSessionId?: string) => {
          if (!mutableCliSessionStore) {
            return false;
          }
          const cleared = await clearCliSessionInStore({
            provider: cliExecutionProvider,
            ...(expectedCliSessionId !== undefined ? { expectedCliSessionId } : {}),
            ...mutableCliSessionStore,
          });
          return applyBindingUpdate(cleared);
        };
        const prepareCliSessionBinding = async () => {
          if (!isClaudeCliProvider(cliExecutionProvider) || !cliSessionBinding?.sessionId) {
            return;
          }
          if (
            hasCliLiveSession({
              backendId: cliExecutionProvider,
              agentId: params.sessionAgentId,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
            }) ||
            (await claudeCliSessionTranscriptHasContent({
              sessionId: cliSessionBinding.sessionId,
              workspaceDir: cliProcessCwd,
            }))
          ) {
            return;
          }

          log.warn(
            `cli session reset: provider=${sanitizeForLog(cliExecutionProvider)} reason=transcript-missing sessionKey=${params.sessionKey ?? params.sessionId}`,
          );

          await clearCliBinding();
        };
        const mediaTaskIdsBefore = getGeneratedMediaTaskIdsForSessionKey(
          params.sessionKey,
          params.sessionAgentId,
        );
        const hasNewMediaTask = () =>
          hasNewGeneratedMediaTaskForSessionKey(
            params.sessionKey,
            mediaTaskIdsBefore,
            params.sessionAgentId,
          );
        await prepareCliSessionBinding();
        const { runtimeContextFragments: supplementalContext } = params.opts;
        const internalEvents = adaptedCompletionTurn.internalEvents;
        // Retain the cleared binding as the preparation candidate so missing-transcript
        // recovery can reseed history without resuming the stale CLI session.
        let result: EmbeddedAgentRunResult;
        try {
          const forkStoreParams =
            cliSessionBinding?.sessionId && mutableCliSessionStore
              ? {
                  provider: cliExecutionProvider,
                  expectedCliSessionId: cliSessionBinding.sessionId,
                  ...mutableCliSessionStore,
                  assertCommitAllowed: () => {
                    assertSettlementCurrent();
                    (params.deferredLifecycle?.signal ?? params.opts.abortSignal)?.throwIfAborted();
                  },
                }
              : undefined;
          result = await runCliAgent({
            ...buildCommonCommandRunParams(params, {
              disableTools,
              bootstrapPromptWarningSignaturesSeen,
            }),
            diagnosticOwner,
            publishContext: turn.publishContext,
            sessionEntry: params.sessionEntry,
            storePath: params.storePath,
            persistAssistantTranscript:
              params.storePath !== undefined && params.sessionStore !== undefined,
            prompt: cliPrompt,
            runtimeContextFragments: buildEventContext(internalEvents, supplementalContext),
            transcriptPrompt: cliTranscriptPrompt,
            modelProvider: params.providerOverride,
            requesterModel: { provider: params.providerOverride, model: params.modelOverride },
            provider: cliExecutionProvider,
            trustedInternalHandoff: completionRetainsRequesterTools
              ? params.opts.trustedInternalHandoff
              : undefined,
            abortSignal: params.deferredLifecycle?.signal ?? params.opts.abortSignal,
            onExecutionStarted: publishCliStartOnExecution(params, assertSettlementCurrent),
            cronCreatorCallerOrigin: params.opts.cronCreatorAuthorityCapability?.callerOrigin,
            requireExplicitMessageTarget:
              params.opts.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey),
            ...cliMcpReplay,
            cliSessionBindingFacts: params.opts.cliSessionBindingFacts,
            cliSessionId: cliSessionBinding?.sessionId,
            cliSessionBinding,
            forkCliSessionOnResume: cliSessionBinding?.forkNextResume === true,
            // A preserved binding stays as-is; otherwise a lost first turn keeps its native session.
            persistStoppedFirstCliSession: params.preserveCliSessionBinding
              ? undefined
              : (binding) =>
                  turn.persistStoppedFirstSession({
                    binding,
                    expectedSession: sessionEntry,
                    sessionStore: params.sessionStore,
                  }),
            ...(forkStoreParams
              ? buildCliSessionForkRunParams(
                  {
                    ...forkStoreParams,
                    assertCommitAllowed: assertSettlementCurrent,
                    abortSignal: params.deferredLifecycle?.signal ?? params.opts.abortSignal,
                  },
                  applyBindingUpdate,
                )
              : {}),
            authProfileId: cliAuthProfileId,
            // Image discovery must use the original turn, before retry/history decoration.
            imagePrompt: params.body,
            // Fallback prompts repeat the current task, so prompt-local images must
            // accompany every CLI process. Native dedupe requires a runtime receipt.
            images: params.opts.images,
            imageOrder: params.opts.imageOrder,
            // Read after admission, so owners follow the reloaded session row.
            ...buildCommandAttemptToolContext(params),
            // Host-bound tool scopes reach the loopback grant, as they reach embedded tools.
            toolBindings: params.opts.toolBindings,
            // Completion relays can carry the trusted source only in their
            // delivery target; the restricted CLI grant must retain that owner.
            currentChannelId:
              params.runContext.currentChannelId ??
              (completionNeedsMessageDelivery
                ? (params.opts.replyTo ?? params.opts.to)
                : undefined),
            toolsAllow: resolveCliRuntimeToolsAllow(cliRuntimeToolsAllow),
            // This loop is the command-origin sibling of the auto-reply fallback
            // candidate, so its CLI grant needs the same delegation gate; the
            // inputs match the tool state this invocation actually runs with.
            ...buildCliMcpDelegationCapabilityBinding(
              resolveDelegationCapability({
                fallbackActive: isFallbackAttempt(params),
                inputProvenance: params.opts.inputProvenance,
                disableTools,
                toolsAllow: runtimeToolsAllow,
              }),
            ),
            cleanupCliLiveSessionOnRunEnd: params.opts.cleanupCliLiveSessionOnRunEnd,
            ...(forkStoreParams && cliSessionBinding?.forkNextResume !== true
              ? {
                  onBeforeForkedCliSessionRetry: async (retry) => {
                    if (hasNewMediaTask() || retry.sessionId !== cliSessionBinding?.sessionId) {
                      return false;
                    }

                    log.warn(
                      `CLI session stalled, arming forked recovery: provider=${sanitizeForLog(cliExecutionProvider)} sessionKey=${forkStoreParams.sessionKey}`,
                    );

                    return applyBindingUpdate(await armCliSessionForkInStore(forkStoreParams));
                  },
                }
              : {}),
            ...(mutableCliSessionStore
              ? {
                  onBeforeFreshCliSessionRetry: async (retry) => {
                    if (hasNewMediaTask()) {
                      return false;
                    }
                    const currentEntry = await readSessionEntryInWorker(
                      {
                        agentId: params.sessionAgentId,
                        sessionKey: mutableCliSessionStore.sessionKey,
                        storePath: mutableCliSessionStore.storePath,
                        readConsistency: "latest",
                      },
                      assertSettlementCurrent,
                    );
                    assertSettlementCurrent();
                    if (
                      hasNewMediaTask() ||
                      getCliSessionBinding(currentEntry, cliExecutionProvider)?.sessionId !==
                        retry.sessionId
                    ) {
                      return false;
                    }

                    log.warn(
                      `CLI session failed, clearing before fresh retry: provider=${sanitizeForLog(cliExecutionProvider)} sessionKey=${mutableCliSessionStore.sessionKey} reason=${sanitizeForLog(retry.reason)}`,
                    );

                    return await clearCliBinding(retry.sessionId);
                  },
                }
              : {}),
          });
        } catch (err) {
          const failedCliSessionBinding = getCliSessionBinding(
            params.sessionEntry,
            cliExecutionProvider,
          );
          const failedCliSessionId = failedCliSessionBinding?.sessionId;
          if (
            isClaudeCliProvider(cliExecutionProvider) &&
            shouldClearFailedCliSessionBinding({
              error: err,
              binding: failedCliSessionBinding,
              bindingReplacedDuringRun: failedCliSessionId !== cliSessionBinding?.sessionId,
              hasNewGeneratedMediaTask: hasNewMediaTask(),
            }) &&
            failedCliSessionId &&
            mutableCliSessionStore
          ) {
            log.warn(
              `CLI session cleared after failed reused turn: provider=${sanitizeForLog(cliExecutionProvider)} sessionKey=${mutableCliSessionStore.sessionKey} reason=${sanitizeForLog(resolveCliSessionClearReason(err))}`,
            );

            await clearCliBinding(failedCliSessionId);
          }
          throw err;
        }
        return settleResult({
          result,
          expectedSession: params.sessionEntry,
          sessionStore: params.sessionStore,
          preserveBinding: params.preserveCliSessionBinding,
        });
      },
    );
  }

  const embeddedRunParams: RunEmbeddedAgentInternalParams = {
    ...buildCommonCommandRunParams(params, { disableTools, bootstrapPromptWarningSignaturesSeen }),
    ...buildCommandAttemptToolContext(params),
    messageTo: params.opts.replyTo ?? params.opts.to,
    hasRepliedRef: params.runContext.hasRepliedRef,
    /** Session-scoped settings every embedded turn of the session runs with. */
    permissionMode: params.sessionEntry?.permissionMode,
    sessionRoot:
      readRunOperatorAuthority(params)?.participationCeiling?.source?.root ??
      params.sessionEntry?.sessionRoot,
    blindPrompt: params.sessionEntry?.blindPrompt,
    ...(params.pluginGeneration ? { pluginGeneration: params.pluginGeneration } : {}),
    agentHarnessId: isRawModelRun ? undefined : resolveSessionPinnedHarnessId(params.sessionEntry),
    modelSelectionLocked: !isRawModelRun && params.sessionEntry?.modelSelectionLocked === true,
    agentHarnessRuntimeOverride: embeddedAgentHarnessOverride,
    agentHarnessRuntimePreparationHint:
      agentHarnessPolicy.runtimeSource !== "implicit" ? agentHarnessPolicy.runtime : undefined,
    prompt: adaptedCompletionTurn.prompt,
    transcriptPrompt: continuationTranscriptBody,
    // CLI retries cannot replay a persisted turn after orphan-user repair removes it.
    images: shouldForwardImagesToEmbedded ? params.opts.images : undefined,
    imageOrder: shouldForwardImagesToEmbedded ? params.opts.imageOrder : undefined,
    clientTools: params.opts.clientTools,
    toolBindings: params.opts.toolBindings,
    provider: params.providerOverride,
    requestedRouteResolution: "resolved",
    resolvedModelSelection: params.resolvedModelSelection,
    preparedModelProfile: params.preparedModelProfile,
    modelThinkingCapability: params.modelThinkingCapability,
    modelFallbacksOverride: params.modelFallbacksOverride,
    authProfileId,
    authProfileIdSource: authProfileId ? harnessAuthSelection.authProfileIdSource : undefined,
    isFinalFallbackAttempt: params.isFinalFallbackAttempt,
    verboseLevel: params.resolvedVerboseLevel,
    execSession: params.sessionEntry,
    sessionPromptDelivery: params.sessionEntry?.delivery,
    execApprovalContinuationPromptRange: embeddedExecApprovalContinuationPromptRange,
    execApprovalContinuationTranscriptPromptRange: continuationTranscriptPromptRange,
    // Hidden internal runs lack an event consumer; visible lanes still feed UI and parent relays.
    suppressLiveStreamOutput:
      params.opts.sessionEffects === "internal" && params.opts.deliver !== true,
    abortSignal: params.opts.abortSignal,
    toolsAllow: runtimeToolsAllow,
    runtimePluginToolGrant: params.opts.runtimePluginToolGrant,
    trustedInternalHandoff: trustedSubagentCompletionHandoff
      ? params.opts.trustedInternalHandoff
      : undefined,
    cronCreatorAuthorityCapability: params.opts.cronCreatorAuthorityCapability,
    internalEvents: adaptedCompletionTurn.internalEvents,
    runtimeContextFragments: params.opts.runtimeContextFragments,
    requireExplicitMessageTarget: params.opts.requireExplicitMessageTarget,
    disableMessageTool: params.opts.disableMessageTool,
    swarmCollector: params.opts.swarmCollector,
    swarmOutputSchema: params.opts.swarmOutputSchema,
    codeModeOverride: params.opts.codeModeOverride,
    agentDir: params.agentDir,
    allowGatewaySubagentBinding: params.opts.allowGatewaySubagentBinding,
    allowTransientCooldownProbe: params.allowTransientCooldownProbe,
    modelRun: params.opts.modelRun,
    promptMode: params.opts.promptMode,
    onAgentEvent: params.onAgentEvent,
    onAttemptStart: params.onAttemptStart,
    onAttemptTerminalReplaced: params.onAttemptTerminalReplaced,
    deferTerminalLifecycle: params.deferTerminalLifecycle,
    onDeferredLifecycleOwner: params.deferredLifecycle?.adopt,
    onDeferredLifecycleAbort: params.deferredLifecycle?.abort,
    onRetryWait: params.deferredLifecycle?.beginRetryWait,
    assistantErrorTranscript: params.assistantErrorTranscript,
    authProfileFailurePolicy: params.authProfileFailurePolicy,
    onCompactionAccounting: params.onCompactionAccounting,
    onCompactionRequestBudget: params.onCompactionRequestBudget,
    onSuccessfulAuthProfile: createCommandSuccessfulAuthProfileCallback(params, {
      authProfileId,
      authProfileIdSource: harnessAuthSelection.authProfileIdSource,
    }),
    onExecutionStarted: async (info) => {
      await params.opts.onExecutionStarted?.();
      if (info?.lifecycleGeneration) {
        params.onLifecycleGenerationChanged?.(info.lifecycleGeneration);
      }
    },
    onSessionIdChanged: params.opts.onSessionIdChanged,
  };
  embeddedRunParams.joinObservation = captureReplyMessageJoinObservation({
    run: { ...embeddedRunParams, sessionFile: params.sessionFile },
    sessionEntry: params.sessionEntry,
  });
  setChannelSourceTurnId(embeddedRunParams, readChannelSourceTurnId(params.runContext));
  setChannelSourceTurnSameThreadRequired(
    embeddedRunParams,
    readChannelSourceTurnSameThreadRequired(params.runContext),
  );
  return runEmbeddedAgent(embeddedRunParams);
}
