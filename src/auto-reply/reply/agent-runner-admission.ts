import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { resolveObservedSessionConversation } from "../../config/sessions/conversation-registry.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { captureOwnedTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { prepareCronRunAdmission } from "../../cron/run-admission.js";
import { isCronOneShotContinuationJob } from "../../cron/service/one-shot-schedule.js";
import { resolveCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import type { MessageActionRunConversation } from "../../gateway/message-action-turn-capability.js";
import { resolveSessionStoreKey } from "../../gateway/session-store-key.js";
import { captureAgentRunLifecycleGeneration } from "../../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../infra/agent-run-registry.js";
import type { AgentRunContext } from "../../infra/agent-run-registry.types.js";
import { drainAgentRunTerminalWrites } from "../../infra/agent-run-terminal-writes.js";
import { registerCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { resolveOutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import {
  bindGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { markReplyRunStep } from "../../sessions/session-controller.watchdog-step.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { resolveReplyScheduledToolPolicy } from "./agent-runner-run-params.js";
import { buildThreadingToolContext } from "./agent-runner-utils.js";
import { prepareChannelRunAdmission } from "./channel-run-admission.js";
import { resolveFollowupAbortSignal } from "./queue/types.js";

export function readRunReplyOrigin(
  ctx: AgentTurnParams["sessionCtx"],
): Pick<AgentRunContext, "replyOrigin"> {
  const channel = ctx.OriginatingChannel;
  if (!channel || isInternalMessageChannel(channel)) {
    return {};
  }
  return {
    replyOrigin: {
      channel,
      ...(ctx.AccountId ? { accountId: ctx.AccountId } : {}),
      ...(ctx.OriginatingTo ? { to: ctx.OriginatingTo } : {}),
    },
  };
}

async function resolveScheduledRunConversation(
  params: AgentTurnParams,
  sessionKey: string,
): Promise<MessageActionRunConversation | undefined> {
  const { agentId, sessionId, config } = params.followupRun.run;
  const observed = await resolveObservedSessionConversation({
    agentId,
    sessionId,
    sessionKey,
    storePath: params.storePath,
  });
  if (!observed) {
    return undefined;
  }
  const cfg = selectLiveRuntimeConfig(config);
  const route = await resolveOutboundSessionRoute({
    cfg,
    channel: observed.channel,
    agentId,
    accountId: observed.accountId,
    target: observed.target,
    threadId: observed.threadId,
    currentSessionKey: sessionKey,
  });
  const storeKey = (key: string) =>
    resolveSessionStoreKey({ cfg, sessionKey: key, storeAgentId: agentId });
  if (!route || storeKey(route.sessionKey) !== storeKey(sessionKey)) {
    return undefined;
  }
  return {
    accountId: observed.accountId,
    toolContext: buildThreadingToolContext({
      sessionCtx: {
        Provider: observed.channel,
        To: observed.target,
        NativeChannelId: observed.nativeChannelId,
        AccountId: observed.accountId,
        MessageThreadId: observed.threadId,
        ChatType: observed.kind,
      },
      config: cfg,
      hasRepliedRef: undefined,
    }),
  };
}

export async function prepareReplyTurnExecution(params: AgentTurnParams, runId: string) {
  const admittedRunContext: { current?: AdmittedRunContext } = {};
  const gatewayContextResolver =
    readChannelContextGatewayContextResolver(params.sessionCtx) ??
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const automation = params.followupRun.run.scheduledAutomation;
  const sessionKey = params.sessionKey ?? params.followupRun.run.sessionKey;
  const assertSourceCurrent = composeSessionSourceAssertion([
    captureOwnedTranscriptWriteAssertion({
      agentId: params.followupRun.run.agentId,
      sessionId: params.followupRun.run.sessionId,
      sessionKey,
      storePath: params.storePath,
    }),
    params.followupRun.run.internalEventExecution?.assertCurrent,
    automation?.assertCurrent,
  ]);
  if (automation && !sessionKey) {
    throw new Error("A scheduled session turn requires its admitted session key");
  }
  const { permissionMode, sessionRoot, permissionCeiling } = params.followupRun.run;
  const executionGrant = {
    permissionMode,
    sessionRoot,
    permissionCeiling,
    scheduledOwnerReadOnly: automation?.ownerReadOnly,
  };
  const onAdmitted = (context: AdmittedRunContext) => {
    bindGatewayContextResolver(context, gatewayContextResolver);
    admittedRunContext.current = context;
    params.followupRun.run.skillLibraryAuthoring?.bind(context);
  };
  const runConversation =
    automation && sessionKey
      ? await resolveScheduledRunConversation(params, sessionKey).catch(() => undefined)
      : undefined;
  const cronAdmission =
    automation && sessionKey
      ? prepareCronRunAdmission({
          scheduledExecution: await automation.occurrence.mint({
            cfg: selectLiveRuntimeConfig(params.followupRun.run.config),
            agentId: params.followupRun.run.agentId,
            runId,
            runSessionKey: sessionKey,
            toolsAllow: resolveCronRunToolsAllow(automation.job),
            operatorAuthority: params.followupRun.operatorAuthority,
          }),
          admissionSource: automation.admissionSource,
          assertSourceCurrent,
          cfg: selectLiveRuntimeConfig(params.followupRun.run.config),
          agentId: params.followupRun.run.agentId,
          runId,
          sessionId: params.followupRun.run.sessionId,
          sessionKey: params.runtimePolicySessionKey ?? sessionKey,
          sourceReplySessionKey: sessionKey,
          runConversation,
          jobId: automation.job.id,
          deliveryAttemptFence: automation.deliveryAttemptFence ?? null,
          operatorAuthority: params.followupRun.operatorAuthority,
          executionGrant,
          channelRequester: resolveCronAuthenticatedChannelRequester(automation.job),
          toolsAllow: resolveCronRunToolsAllow(automation.job),
          scheduledToolPolicy: resolveReplyScheduledToolPolicy(params.followupRun.run),
          executionIdentity: automation.executionIdentity,
          ingressBoundary: "cron.session-agent",
          resolveGatewayContext: gatewayContextResolver,
          onAdmitted,
        })
      : undefined;
  const preparedRunAdmission =
    cronAdmission?.preparedRunAdmission ??
    prepareChannelRunAdmission({
      sourceContext: params.followupRun.run,
      cfg: selectLiveRuntimeConfig(params.followupRun.run.config),
      runId,
      agentId: params.followupRun.run.agentId,
      ingressKind: "channel",
      boundary: "auto-reply.agent-runner",
      operatorAuthority: params.followupRun.operatorAuthority,
      executionGrant,
      evidence: params.followupRun.channelAdmissionEvidence,
      gatewayLocalUserIngress: params.followupRun.gatewayLocalUserIngress,
      assertSourceCurrent,
      onAdmitted,
    });
  let releaseCronSource: (() => void) | undefined;
  const closeAdmission = () => {
    try {
      (cronAdmission?.close ?? preparedRunAdmission.close)();
    } finally {
      releaseCronSource?.();
    }
  };
  try {
    if (cronAdmission && automation) {
      releaseCronSource = registerCronRunExecSource(runId, {
        agentId: params.followupRun.run.agentId,
        jobId: automation.job.id,
        jobName: automation.job.name,
        jobConfigRevision: resolveCronJobConfigRevision(automation.job),
        standingGrantAuthority: cronAdmission.standingGrantAuthority,
      });
    }
    const abortSignals = [
      params.replyOperation?.abortSignal,
      params.opts?.abortSignal,
      resolveFollowupAbortSignal(params.followupRun),
    ].filter((signal): signal is AbortSignal => signal !== undefined);
    const deferredLifecycle = createDeferredEmbeddedRunLifecycleManager({
      replyOperation: params.replyOperation,
      runId,
      agentId: params.followupRun.run.agentId,
      sessionId: params.followupRun.run.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.followupRun.run.sessionFile,
      abortSignal: abortSignals.length > 1 ? AbortSignal.any(abortSignals) : abortSignals[0],
    });
    return {
      preparedRunAdmission,
      admittedRunContext,
      deferredLifecycle,
      scheduledMessageActionTurnCapability: cronAdmission?.messageActionTurnCapability,
      async close() {
        const trace = {
          config: params.followupRun.run.config,
          attributes: { runId },
          omitErrorMessage: true,
        };
        try {
          markReplyRunStep(params.replyOperation, "deferred-lifecycle");
          await measureDiagnosticsTimelineSpan(
            "reply.execution_close.deferred_lifecycle",
            () => deferredLifecycle.complete(),
            trace,
          );
        } finally {
          markReplyRunStep(params.replyOperation, "terminal-writes");
          await measureDiagnosticsTimelineSpan(
            "reply.execution_close.terminal_writes",
            () => drainAgentRunTerminalWrites(preparedRunAdmission.operationalRunInstance),
            trace,
          ).finally(closeAdmission);
        }
      },
    };
  } catch (error) {
    closeAdmission();
    throw error;
  }
}

export function prepareReplyTurnRunSource(params: AgentTurnParams, runId: string) {
  const automation = params.followupRun.run.scheduledAutomation;
  let runContextOwnerToken: string | undefined;
  return {
    claim() {
      automation?.assertCurrent();
      if (automation) {
        runContextOwnerToken = claimAgentRunContext(
          runId,
          {
            sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
            sessionId: params.followupRun.run.sessionId,
            agentId: params.followupRun.run.agentId,
            lifecycleGeneration: captureAgentRunLifecycleGeneration(runId),
            cronRunsByJobId: new Map([
              [
                automation.job.id,
                {
                  nextCheckEnabled:
                    automation.job.pacing !== undefined ||
                    isCronOneShotContinuationJob(automation.job),
                  assertCurrent: () => {
                    automation.assertCurrent();
                    if (
                      !params.replyOperation ||
                      params.replyOperation.result ||
                      params.replyOperation.abortSignal.aborted
                    ) {
                      throw new Error("Automation reply owner has closed");
                    }
                  },
                },
              ],
            ]),
          },
          { trackOwner: true, ownsContext: true },
        );
        if (!runContextOwnerToken) {
          throw new Error("The scheduled run context already has an exclusive owner");
        }
      }
    },
    close() {
      releaseAgentRunContext(runId, runContextOwnerToken);
    },
  };
}
