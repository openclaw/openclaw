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
import { drainAgentRunTerminalWrites } from "../../infra/agent-run-terminal-writes.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { delegateMemoryAudience, isHostMemoryAudience } from "../memory-audience.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { readToolPolicyCeilingOrigin } from "./tool-policy-ceiling.js";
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
    "toolPolicyCeilingOrigin" in params ||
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
  const config = params.config ?? getRuntimeConfig();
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
  try {
    preparedRunAdmission = prepareAgentRunAdmission({
      cfg: config,
      operationalRunInstance: createOperationalRunInstanceRef(params.runId),
      executionGrant: { permissionMode: params.permissionMode, sessionRoot: params.sessionRoot },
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
  params.abortSignal?.addEventListener("abort", close, { once: true });
  try {
    params.abortSignal?.throwIfAborted();
    const {
      githubPublicationAvailable: _,
      permissionMode: _permissionMode,
      sessionRoot: _sessionRoot,
      toolPolicyCeilingSessionKey,
      ...runParams
    } = params;
    const toolPolicyCeilingOrigin = await readToolPolicyCeilingOrigin(
      config,
      toolPolicyCeilingSessionKey,
    );
    const onBlockReply = runParams.onBlockReply;
    if (onBlockReply && !runParams.resolveReplyDelivery) {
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
      toolPolicyCeilingOrigin,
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
    try {
      await drainAgentRunTerminalWrites(preparedRunAdmission.operationalRunInstance);
    } finally {
      params.abortSignal?.removeEventListener("abort", close);
      close();
    }
  }
}
