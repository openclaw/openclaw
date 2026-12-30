import { isFencedProviderReadAction } from "../../channels/plugins/message-action-dispatch.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveCurrentPromptReaction,
  resolveMessageActionTurnAuthorization,
  resolveMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

export function createMessageToolTurnAuthority(params: {
  token?: string;
  agentId?: string;
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  getConfig: () => OpenClawConfig;
  admitScheduledInvocation?: () => OpenClawConfig;
}) {
  const { token, agentId, runId, sessionKey, sessionId } = params;
  const caller = getGatewayToolCallerIdentity();
  let capturedSourceReplyOperation =
    sessionId && runId ? findSessionControllerOperationByRunId(runId) : undefined;
  if (!capturedSourceReplyOperation && sessionId && !caller?.operationalRunInstance) {
    const current = resolveReplyRunForCurrentSessionId(sessionId);
    capturedSourceReplyOperation = current.kind === "one" ? current.operation : undefined;
  }
  const lookup =
    agentId && sessionKey ? { token, agentId, runId, sessionKey, sessionId } : undefined;
  const resolve = () => lookup && resolveMessageActionTurnAuthorization(lookup);
  return {
    scheduledDiscordRead: () => {
      const scheduled = resolve()?.scheduled;
      return scheduled && scheduled.discordReadAccountFor !== undefined;
    },
    captureCaller: (
      signal: AbortSignal | undefined,
      capture: () => SessionSourceAssertion | undefined,
    ) => {
      if (signal?.aborted) {
        throw createAbortError("Message send aborted");
      }
      const assertCurrent = capture();
      assertCurrent?.();
      return composeSessionSourceAssertion([assertCurrent], (assertSource) => {
        assertSource();
        if (signal?.aborted) {
          throw createAbortError("Message action aborted");
        }
      });
    },
    beginInvocation: (action: string) => {
      const sourceReplyOperation =
        capturedSourceReplyOperation ??
        (sessionId && runId ? findSessionControllerOperationByRunId(runId) : undefined);
      const authorization = resolve();
      const isRead = isFencedProviderReadAction(action);
      const dashboardRead = authorization?.assertDashboardReadCurrent;
      const readOnly = dashboardRead || authorization?.channelReadSource;
      const currentPromptReaction = lookup && resolveCurrentPromptReaction(lookup);
      const admitScheduled = authorization?.scheduled && params.admitScheduledInvocation;
      if (authorization?.scheduled && !admitScheduled) {
        throw new Error("Scheduled message invocation requires current tool policy admission.");
      }
      return {
        authorization,
        currentPromptReaction,
        sourceReplyOperation,
        sourceReplyProgress: readSourceReplyProgress(sourceReplyOperation),
        config: admitScheduled ? admitScheduled() : params.getConfig(),
        hasChannelTurnContext: Boolean(
          authorization &&
          !authorization.scheduled &&
          !authorization.deliveryAttempt &&
          !readOnly &&
          !currentPromptReaction,
        ),
        gatewayTurnCapability: readOnly && !isRead ? undefined : token,
        // Dashboard sends stay unattested, except on channels that bind a reply receipt
        // to the sending session. Without this the later read cannot be authorized.
        receiptTurnCapability:
          action === "send" && dashboardRead && !authorization?.channelReadSource
            ? token
            : undefined,
        scheduledRead: isRead ? authorization?.scheduled : undefined,
        assertDashboardReadCurrent: isRead ? dashboardRead : undefined,
      };
    },
    assertCurrent: () => {
      if (token?.trim() && (!lookup || !resolveMessageActionTurnCapability(lookup))) {
        throw new Error("message action turn capability is no longer active");
      }
    },
  };
}
