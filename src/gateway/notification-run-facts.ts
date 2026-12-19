import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import type { CompletionPushConsent } from "./node-registry.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";

export function captureIosCompletion(
  client: GatewayClient | null | undefined,
  versions?: ReadonlyMap<string, CompletionPushConsent>,
) {
  const deviceId = client?.connect?.device?.id;
  if (!deviceId || client?.connect?.client?.id !== GATEWAY_CLIENT_IDS.IOS_APP || !versions) {
    return undefined;
  }
  const consent = versions.get(deviceId);
  if (!consent) {
    return undefined;
  }
  let claimed = false;
  return {
    deviceId,
    profileId: client.authenticatedUserProfile?.profileId,
    peerKey: client.internal?.openclawIdPrincipal?.peerKey,
    currentVersion: () => (versions.get(deviceId) === consent ? consent.version : undefined),
    claim: () => {
      if (claimed) {
        return false;
      }
      claimed = true;
      return true;
    },
  };
}

export function captureNotificationRunFacts(runId: string): NotificationRunFacts | undefined {
  const run = getAgentRunContext(runId);
  if (!run) {
    return undefined;
  }
  return {
    automation:
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId)) &&
      (Boolean(run.cronRunsByJobId?.size) || isCronSessionKey(run.sessionKey)),
    ...(run.iosCompletion && run.sessionId && run.sessionKey
      ? {
          iosCompletion: {
            ...run.iosCompletion,
            sessionId: run.sessionId,
            sessionKey: run.sessionKey,
            agentId: run.agentId,
          },
        }
      : {}),
    ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
  };
}

export function completeNotificationRunFacts(
  facts: NotificationRunFacts | undefined,
  mediaOnly: boolean,
  completionMessageId?: string,
): NotificationRunFacts | undefined {
  return facts
    ? {
        ...facts,
        ...(mediaOnly ? { replied: true } : {}),
        ...(completionMessageId ? { completionMessageId } : {}),
      }
    : undefined;
}
