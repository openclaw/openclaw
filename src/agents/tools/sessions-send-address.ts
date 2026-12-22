import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  logSessionOwnershipLookupFailure,
  lookupFailedDenialMessage,
  lookupFailedOperationMessage,
  sessionOwnershipLookupFailure,
} from "../../plugin-sdk/session-visibility-internal.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { isExpectedSessionLookupMiss, type resolveSessionToolContext } from "./sessions-helpers.js";
import { sendFailure } from "./sessions-send-helpers.js";
import { resolveConfiguredAgentMainSessionKey } from "./sessions-send-tool.delivery.js";
import { readSessionsSendTarget } from "./sessions-send-tool.input.js";

export async function resolveSendAddress(
  params: Record<string, unknown>,
  {
    cfg,
    mainKey,
    restrictToSpawned,
    a2aPolicy,
    effectiveRequesterKey,
  }: Pick<
    ReturnType<typeof resolveSessionToolContext>,
    "cfg" | "mainKey" | "restrictToSpawned" | "a2aPolicy" | "effectiveRequesterKey"
  >,
  requesterAgentId: string,
  gatewayCall: AgentToolGatewayRequestCaller,
) {
  const targetInput = readSessionsSendTarget(params);
  if (!targetInput.ok) {
    return sendFailure("error", targetInput.error);
  }
  const { sessionKeyParam, labelParam, labelAgentIdInput, explicitTargetAgentId } = targetInput;

  let sessionKey = sessionKeyParam;
  let resolvedTargetAgentId: string | undefined;
  let resolvedLabelKey: string | undefined;
  if (!sessionKey && !labelParam && explicitTargetAgentId) {
    const agentMainKey = resolveConfiguredAgentMainSessionKey({
      cfg,
      agentId: explicitTargetAgentId,
      mainKey,
    });
    if (!agentMainKey) {
      return sendFailure(
        "error",
        `Agent "${labelAgentIdInput}" not found. Run openclaw agents list to see configured agents.`,
      );
    }
    sessionKey = agentMainKey;
  }
  if (!sessionKey && labelParam) {
    const requestedAgentId = explicitTargetAgentId;
    if (restrictToSpawned && requestedAgentId && requestedAgentId !== requesterAgentId) {
      return sendFailure(
        "forbidden",
        "Sandboxed sessions_send label lookup is limited to this agent",
      );
    }

    if (requesterAgentId && requestedAgentId && requestedAgentId !== requesterAgentId) {
      if (!a2aPolicy.enabled) {
        return sendFailure(
          "forbidden",
          "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.",
        );
      }
      if (!a2aPolicy.isAllowed(requesterAgentId, requestedAgentId)) {
        return sendFailure(
          "forbidden",
          "Agent-to-agent messaging denied by tools.agentToAgent.allow.",
        );
      }
    }

    let resolvedKey = "";
    try {
      const resolved = await gatewayCall<{ agentId?: string; key: string }>({
        method: "sessions.resolve",
        params: {
          label: labelParam,
          ...(explicitTargetAgentId ? { agentId: explicitTargetAgentId } : {}),
          ...(restrictToSpawned ? { spawnedBy: effectiveRequesterKey } : {}),
        },
        timeoutMs: 10_000,
      });
      resolvedKey = normalizeOptionalString(resolved?.key) ?? "";
      resolvedTargetAgentId = normalizeOptionalString(resolved?.agentId);
    } catch (err) {
      if (!isExpectedSessionLookupMiss(err)) {
        const failure = sessionOwnershipLookupFailure(err);
        logSessionOwnershipLookupFailure({
          requesterSessionKey: effectiveRequesterKey,
          failure,
        });
        return sendFailure(
          restrictToSpawned ? "forbidden" : "error",
          restrictToSpawned
            ? lookupFailedDenialMessage("send", failure.kind)
            : lookupFailedOperationMessage("send", failure.kind),
        );
      }
    }

    if (!resolvedKey) {
      return sendFailure(
        restrictToSpawned ? "forbidden" : "error",
        restrictToSpawned
          ? "Session not visible from this sandboxed agent session."
          : `No session found with label: ${labelParam}`,
      );
    }
    sessionKey = resolvedKey;
    resolvedLabelKey = resolvedKey;
  }

  if (!sessionKey) {
    return sendFailure("error", "Either sessionKey or label is required");
  }
  return {
    sessionKey,
    sessionKeyParam,
    labelParam,
    explicitTargetAgentId,
    resolvedLabelKey,
    resolvedTargetAgentId,
  };
}
