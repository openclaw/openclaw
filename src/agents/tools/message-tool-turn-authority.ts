import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalStringifiedId } from "@openclaw/normalization-core/string-coerce";
import { isFencedProviderReadAction } from "../../channels/plugins/message-action-dispatch.js";
import { resolveSessionConversationRef } from "../../channels/plugins/session-conversation.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
  resolveCurrentPromptReaction,
  resolveMessageActionTurnAuthorization,
  resolveMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { MessageToolOptions } from "./message-tool-execution.types.js";

function acquireTelegramTopicReaction(
  lookup: Parameters<typeof resolveMessageActionTurnAuthorization>[0] | undefined,
  options: MessageToolOptions,
  entry: SessionEntry | undefined,
  parent: ReturnType<typeof resolveMessageActionTurnAuthorization>,
) {
  const caller = getGatewayToolCallerIdentity();
  if (
    !caller ||
    !lookup ||
    !lookup.sessionId ||
    !lookup.runId ||
    lookup.agentId !== caller.agentId ||
    lookup.sessionKey !== caller.sessionKey ||
    lookup.runId !== caller.operationalRunInstance?.runId ||
    (lookup.token && !options.scheduledToolPolicy) ||
    (options.scheduledToolPolicy && !parent?.scheduled) ||
    parent?.toolContext ||
    options.conversationReadOrigin === "direct-operator" ||
    (entry && entry.sessionId !== lookup.sessionId)
  ) {
    return undefined;
  }
  const { sessionKey, sessionId, runId } = lookup;
  const requester = caller.requesterOrigin;
  if (
    (requester &&
      (requester.sessionKey !== sessionKey || requester.messageProvider !== "telegram")) ||
    (options.sourceReplyOnly && !requester)
  ) {
    return undefined;
  }
  const topic = resolveSessionConversationRef(sessionKey);
  if (
    topic?.channel !== "telegram" ||
    topic.kind !== "group" ||
    !parseStrictPositiveInteger(topic.threadId)
  ) {
    return undefined;
  }
  const delivery = entry?.delivery?.kind === "external" ? entry.delivery.context : undefined;
  const accountId = delivery?.accountId ?? requester?.accountId;
  const matches = (target: string) => {
    const id = normalizeConversationPeerId("telegram", target);
    return id === topic.id || id === topic.rawId;
  };
  if (
    !accountId ||
    (options.agentAccountId && options.agentAccountId !== accountId) ||
    (delivery &&
      (delivery.channel !== "telegram" ||
        delivery.accountId !== accountId ||
        !delivery.to ||
        !matches(delivery.to) ||
        normalizeOptionalStringifiedId(delivery.threadId) !== topic.threadId)) ||
    (!delivery &&
      (!(requester?.groupId || requester?.conversationId) || requester.messageThreadId == null)) ||
    (requester &&
      ((requester.accountId && requester.accountId !== accountId) ||
        (requester.groupId && !matches(requester.groupId)) ||
        (requester.conversationId && !matches(requester.conversationId)) ||
        (requester.messageThreadId != null &&
          normalizeOptionalStringifiedId(requester.messageThreadId) !== topic.threadId)))
  ) {
    return undefined;
  }
  const policy = parent?.scheduled?.policy;
  if (
    policy?.mode === "account" &&
    (policy.ownerAccountId !== accountId ||
      policy.ownerSessionKey !== sessionKey ||
      policy.ownerOrigin?.kind !== "external" ||
      policy.ownerOrigin.channel !== "telegram")
  ) {
    return undefined;
  }
  const toolContext = {
    currentChannelProvider: "telegram" as const,
    currentChannelId: topic.id,
    currentMessagingTarget: topic.id,
    currentThreadTs: topic.threadId,
    currentChatType: "group" as const,
    currentMessageId: undefined,
  };
  const token = mintMessageActionTurnCapability({
    agentId: lookup.agentId,
    sessionKey,
    sessionId,
    runId,
    requesterAccountId: accountId,
    scheduled: parent?.scheduled,
    deliveryAttempt: parent?.deliveryAttempt,
    toolContext,
  });
  return {
    token,
    toolContext,
    accountId,
    [Symbol.dispose]() {
      revokeMessageActionTurnCapability(token);
    },
  };
}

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
  const resolve = (invocationToken = token) =>
    lookup && resolveMessageActionTurnAuthorization({ ...lookup, token: invocationToken });
  return {
    acquireTelegramTopicReaction: (options: MessageToolOptions, entry?: SessionEntry) =>
      acquireTelegramTopicReaction(lookup, options, entry, resolve()),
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
    beginInvocation: (action: string, reactionToken?: string) => {
      const sourceReplyOperation =
        capturedSourceReplyOperation ??
        (sessionId && runId ? findSessionControllerOperationByRunId(runId) : undefined);
      const authorization = resolve(reactionToken);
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
        gatewayTurnCapability: readOnly && !isRead ? undefined : (reactionToken ?? token),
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
