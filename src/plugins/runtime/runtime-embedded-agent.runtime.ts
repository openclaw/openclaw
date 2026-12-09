import { randomUUID } from "node:crypto";
import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
} from "../../agents/admitted-run-context.js";
import { runEmbeddedAgent as runEmbeddedAgentCore } from "../../agents/embedded-agent.js";
import { recordRuntimeActionDecision } from "../../audit/runtime-action-decision.js";
import {
  getReplyPayloadMetadata,
  isFastModeAutoProgressPayload,
  isReplyPayloadTerminalContent,
} from "../../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readPluginSessionWorkAuthority } from "../../gateway/plugin-session-work-authority.js";
import { drainAgentRunTerminalWrites } from "../../infra/agent-run-terminal-writes.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { delegateMemoryAudience, isHostMemoryAudience } from "../memory-audience.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import type { PluginRuntime } from "./types.js";

export const runPluginEmbeddedAgent: PluginRuntime["agent"]["runEmbeddedAgent"] = async (
  params,
) => {
  const pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId;
  if (!pluginId) {
    throw new Error("Plugin embedded-agent execution requires an active plugin runtime scope.");
  }
  if (
    "admittedRunContext" in params ||
    "preparedRunAdmission" in params ||
    "compactionCountOwner" in params ||
    "onCompactionAccounting" in params ||
    "beforeRecoveryCompaction" in params ||
    "disableCompactionRecovery" in params ||
    "onContextAccountingEvent" in params ||
    "onDeferredLifecycleOwner" in params ||
    "onDeferredLifecycleAbort" in params ||
    "onRetryWait" in params
  ) {
    throw new Error("Plugin embedded-agent execution cannot supply host run authority.");
  }
  if (params.memoryAudience && !isHostMemoryAudience(params.memoryAudience)) {
    throw new Error("Plugin embedded-agent memory audience must be host-minted.");
  }
  params.abortSignal?.throwIfAborted();
  // Plugin turns can outlive both the triggering request root and its async work scope.
  return runWithGatewayDetachedWorkContinuation(
    () => runPluginEmbeddedAgentTurn(pluginId, params),
    `plugin:${pluginId}:run-embedded-agent`,
    params.abortSignal,
  );
};

async function runPluginEmbeddedAgentTurn(
  pluginId: string,
  params: Parameters<PluginRuntime["agent"]["runEmbeddedAgent"]>[0],
) {
  const service = readPluginSessionWorkAuthority();
  if (service) {
    service.assertCurrent();
    if (
      service.pluginId !== pluginId ||
      (params.sessionTarget?.sessionKey ?? params.sessionKey) !== service.target.sessionKey ||
      (params.sessionTarget?.agentId ?? params.agentId ?? "main") !== service.target.agentId
    ) {
      throw new Error("Accepted service work cannot run in another conversation");
    }
  }
  const config = params.config ?? getRuntimeConfig();
  // The child run owns its delegated grant: it binds the child's current incarnation
  // and close() releases it, so a reset child cannot keep reading memory.
  const delegated = params.memoryAudience
    ? await delegateMemoryAudience(params.memoryAudience, {
        sessionKey: params.sessionKey?.trim() ?? params.sessionTarget?.sessionKey ?? "",
        storePath:
          params.sessionTarget?.storePath ??
          resolveSessionStorePathCore(config.session?.store, {
            agentId: params.memoryAudience.agentId,
          }),
        detached: params.sessionPersistence === "detached",
        assertCallerCurrent: () => params.abortSignal?.throwIfAborted(),
      })
    : undefined;
  const decisionOccurrenceId = randomUUID();
  let admittedRunContext: AdmittedRunContext | undefined;
  let preparedRunAdmission: ReturnType<typeof prepareAgentRunAdmission>;
  // Admission preparation is the last step before close() owns the delegated grant.
  try {
    preparedRunAdmission = prepareAgentRunAdmission({
      cfg: config,
      operatorAuthority: service?.operatorAuthority,
      assertSourceCurrent: service?.assertCurrent,
      operationalRunInstance: createOperationalRunInstanceRef(params.runId),
      facts: {
        runId: params.runId,
        agentId: params.sessionTarget?.agentId ?? params.agentId ?? "main",
        ingress: {
          kind: "plugin",
          boundary: "plugin-runtime",
          rawSourceRef: pluginId,
          state: "present",
        },
      },
      onAdmitted: (context) => {
        admittedRunContext = context;
        const token = context.executionIdentityToken;
        recordRuntimeActionDecision({
          token,
          family: "plugin",
          operation: "run",
          outcome: "allowed",
          coverageState: "enforced",
          reasonCode: "plugin_runtime_owner_admitted",
          owner: "plugin-runtime",
          decisionBoundary: "plugin.runtime.run-embedded-agent",
          policyRefs: ["plugin:registered-owner", "run:admission"],
          summary: "The registered plugin owner passed exact run admission.",
          remediation: [],
          discriminator: JSON.stringify([
            pluginId,
            params.runId,
            decisionOccurrenceId,
            "admission",
          ]),
        });
      },
    });
  } catch (error) {
    delegated?.release();
    throw error;
  }
  let closed = false;
  let legacyReplyCustodyIndex = -1;
  let minimumReplyMessageIndex = 0;
  const close = () => {
    if (!closed) {
      closed = true;
      legacyReplyCustodyIndex = -1;
      preparedRunAdmission.close();
      delegated?.release();
    }
  };
  // Abort owns authority revocation independently of core completion; the
  // post-registration check closes the prepare-to-listener race.
  params.abortSignal?.addEventListener("abort", close, { once: true });
  try {
    params.abortSignal?.throwIfAborted();
    const { githubPublicationAvailable: _, ...runParams } = params;
    const onBlockReply = runParams.onBlockReply;
    if (onBlockReply && !runParams.resolveReplyDelivery) {
      // Shipped block callbacks own normal channel messages, unlike partial
      // previews. Handoff retains caller custody, not proof of delivery: a
      // callback can throw after sending. Only its observer can prove no send.
      runParams.onBlockReply = async (payload, context) => {
        const messageIndex =
          context?.assistantMessageIndex ??
          getReplyPayloadMetadata(payload)?.assistantMessageIndex ??
          0;
        const retainsCustody =
          isReplyPayloadTerminalContent(payload) &&
          !isFastModeAutoProgressPayload(payload) &&
          resolveSendableOutboundReplyParts(payload).hasContent;
        if (!closed && retainsCustody && messageIndex >= minimumReplyMessageIndex) {
          legacyReplyCustodyIndex = Math.max(legacyReplyCustodyIndex, messageIndex);
        }
        await onBlockReply(payload, context);
      };
      runParams.resolveReplyDelivery = async (minimumAssistantMessageIndex = 0) => {
        minimumReplyMessageIndex = Math.max(minimumReplyMessageIndex, minimumAssistantMessageIndex);
        return !closed && legacyReplyCustodyIndex >= minimumReplyMessageIndex
          ? "pending"
          : "missing";
      };
    }
    const result = await runEmbeddedAgentCore({
      ...runParams,
      ...(service?.voiceCallerRestrictions
        ? {
            senderId: undefined,
            senderName: undefined,
            senderUsername: undefined,
            senderE164: undefined,
            senderIsOwner: false,
          }
        : {}),
      ...(service
        ? {
            requesterOrigin: service.requesterOrigin,
            operatorProfileId: service.operatorAuthority?.profileId,
            abortSignal: AbortSignal.any([
              service.signal,
              ...(runParams.abortSignal ? [runParams.abortSignal] : []),
            ]),
          }
        : {}),
      memoryAudience: delegated?.audience,
      config,
      preparedRunAdmission,
    });
    if (admittedRunContext && getAdmittedRunDelegatedAuthority(admittedRunContext)) {
      recordRuntimeActionDecision({
        token: admittedRunContext.executionIdentityToken,
        family: "plugin",
        operation: "run",
        outcome: "allowed",
        coverageState: "attribution-only",
        reasonCode: "plugin_runtime_completed",
        owner: "plugin-runtime",
        decisionBoundary: "plugin.runtime.run-embedded-agent",
        summary: "The plugin-owned runtime completed; this is attribution, not authorization.",
        remediation: [],
        discriminator: JSON.stringify([pluginId, params.runId, decisionOccurrenceId, "completion"]),
      });
    }
    return result;
  } finally {
    // Accepted terminal writes commit under this admission; abort still closes it immediately.
    try {
      await drainAgentRunTerminalWrites(preparedRunAdmission.operationalRunInstance);
    } finally {
      params.abortSignal?.removeEventListener("abort", close);
      close();
    }
  }
}
