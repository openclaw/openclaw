import { normalizeOptionalStringifiedId } from "@openclaw/normalization-core/string-coerce";
import { isFencedProviderReadAction } from "../../channels/plugins/message-action-dispatch.js";
import { resolveChannelPluginRegistration } from "../../channels/plugins/registry.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { matchesSessionTranscriptRef } from "../../config/sessions/transcript-store-identity.js";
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
import { getActiveAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import { isCompletionReportInputProvenance } from "../../sessions/input-provenance.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { resolveReplyRunForCurrentSessionId } from "../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { parseRawSessionConversationRef } from "../../sessions/session-key-utils.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { MessageToolOptions } from "./message-tool-execution.types.js";

function acquireTopicReaction(
  lookup: Parameters<typeof resolveMessageActionTurnAuthorization>[0] | undefined,
  options: MessageToolOptions,
  entry: SessionEntry | undefined,
  parent: ReturnType<typeof resolveMessageActionTurnAuthorization>,
  requestedChannel?: string,
) {
  const caller = getGatewayToolCallerIdentity();
  if (
    !caller?.operationalRunInstance ||
    !lookup?.sessionId ||
    !lookup.runId ||
    lookup.agentId !== caller.agentId ||
    !matchesSessionTranscriptRef(lookup, caller.sessionKey, entry?.sessionId ?? lookup.sessionId) ||
    (lookup.token && !options.scheduledToolPolicy) ||
    (options.scheduledToolPolicy && !parent?.scheduled) ||
    parent?.toolContext ||
    options.conversationReadOrigin === "direct-operator"
  ) {
    return undefined;
  }
  const { sessionKey, sessionId, runId } = lookup;
  const ref = parseRawSessionConversationRef(sessionKey);
  if (!ref || ref.kind !== "group" || (requestedChannel && requestedChannel !== ref.channel)) {
    return undefined;
  }
  const { channel, kind, rawId } = ref;
  const registration = resolveChannelPluginRegistration(channel);
  const resolveTopic =
    registration?.origin === "bundled"
      ? registration.plugin.messaging?.resolveSessionConversation
      : undefined;
  const topic = resolveTopic?.({ kind, rawId });
  if (!topic?.supportsObservedThreadReactions || !topic.threadId || !resolveTopic) {
    return undefined;
  }
  const handoff = options.completionReactionSource;
  const completion =
    options.sourceReplyOnly ||
    handoff ||
    isCompletionReportInputProvenance(options.inputProvenance);
  const requester = completion ? handoff?.retainedRequesterOrigin : caller.requesterOrigin;
  if (
    completion &&
    (!handoff ||
      !requester ||
      !caller.requesterOrigin ||
      !matchesSessionTranscriptRef(lookup, handoff.targetSessionKey, handoff.targetSessionId))
  ) {
    return undefined;
  }
  const delivery = entry?.delivery?.kind === "external" ? entry.delivery.context : undefined;
  const accountId = delivery?.accountId ?? requester?.accountId;
  if (!accountId || (options.agentAccountId && options.agentAccountId !== accountId)) {
    return undefined;
  }
  const matches = (target: string, thread?: string | number | null) => {
    const id = normalizeConversationPeerId(channel, target);
    const parsed = resolveTopic({ kind, rawId: id });
    const separate = normalizeOptionalStringifiedId(thread);
    return (
      (parsed?.id ?? id) === topic.id &&
      (parsed?.threadId ?? separate) === topic.threadId &&
      (thread == null || separate === topic.threadId)
    );
  };
  if (
    delivery &&
    (delivery.channel !== channel ||
      delivery.accountId !== accountId ||
      !delivery.to ||
      !matches(delivery.to, delivery.threadId))
  ) {
    return undefined;
  }
  if (!delivery && !(requester?.groupId || requester?.conversationId)) {
    return undefined;
  }
  for (const source of new Set([requester, caller.requesterOrigin])) {
    const sourceThread = source?.messageThreadId ?? (delivery ? topic.threadId : undefined);
    if (
      source &&
      (source.sessionKey !== sessionKey ||
        source.messageProvider !== channel ||
        (source.accountId && source.accountId !== accountId) ||
        (source.groupId && !matches(source.groupId, sourceThread)) ||
        (source.conversationId && !matches(source.conversationId, sourceThread)) ||
        (source.messageThreadId != null &&
          normalizeOptionalStringifiedId(source.messageThreadId) !== topic.threadId))
    ) {
      return undefined;
    }
  }
  const policy = parent?.scheduled?.policy;
  if (
    policy?.mode === "account" &&
    (policy.ownerAccountId !== accountId ||
      policy.ownerSessionKey !== sessionKey ||
      policy.ownerOrigin?.kind !== "external" ||
      policy.ownerOrigin.channel !== channel)
  ) {
    return undefined;
  }
  if (
    !getActiveAgentRunDelegatedAuthority({
      instanceId: caller.operationalRunInstance.instanceId,
      runId,
    })
  ) {
    return undefined;
  }
  const toolContext = {
    currentChannelProvider: channel,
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
    acquireTopicReaction: (
      options: MessageToolOptions,
      entry?: SessionEntry,
      requestedChannel?: string,
    ) => acquireTopicReaction(lookup, options, entry, resolve(), requestedChannel),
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
