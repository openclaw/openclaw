import { visibleMessagingToolEvidence } from "../../embedded-agent-messaging-evidence.js";
import { MAX_MESSAGING_HISTORY_ENTRIES } from "../../embedded-agent-messaging-history.js";
import { hasAsyncActivity } from "./attempt-terminal-evidence.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function copyMessagingToolHistory(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    | "messagingToolSentTargets"
    | "messagingToolSentTexts"
    | "messagingToolSentMediaUrls"
    | "messagingToolSourceReplyPayloads"
  >,
  previous?: Partial<EmbeddedRunAttemptResult>,
) {
  const append = <T>(current: T[], before: T[] | undefined): T[] =>
    previous ? [...(before ?? []), ...current].slice(-MAX_MESSAGING_HISTORY_ENTRIES) : current;
  return {
    ...visibleMessagingToolEvidence(
      append(attempt.messagingToolSentTargets, previous?.messagingToolSentTargets),
      append(attempt.messagingToolSentTexts, previous?.messagingToolSentTexts),
    ),
    messagingToolSentMediaUrls: append(
      attempt.messagingToolSentMediaUrls,
      previous?.messagingToolSentMediaUrls,
    ),
    messagingToolSourceReplyPayloads: previous
      ? append(
          attempt.messagingToolSourceReplyPayloads ?? [],
          previous.messagingToolSourceReplyPayloads,
        )
      : attempt.messagingToolSourceReplyPayloads,
  };
}

export function copyAttemptDeliveryState(
  attempt: EmbeddedRunAttemptResult & { asyncWorkStarted?: true },
  previous?: Partial<EmbeddedRunAttemptResult> & { asyncWorkStarted?: true },
) {
  return {
    latestMcpAppChannelView: attempt.latestMcpAppChannelView ?? previous?.latestMcpAppChannelView,
    latestMcpConnectAction: attempt.latestMcpConnectAction ?? previous?.latestMcpConnectAction,
    didSendViaMessagingTool: previous?.didSendViaMessagingTool || attempt.didSendViaMessagingTool,
    sourceReplyDelivered: previous?.sourceReplyDelivered || attempt.sourceReplyDelivered,
    sourceReplyDeliveryState:
      attempt.sourceReplyDeliveryState ?? previous?.sourceReplyDeliveryState,
    didDeliverSourceReplyViaMessageTool:
      previous?.didDeliverSourceReplyViaMessageTool === true ||
      attempt.didDeliverSourceReplyViaMessageTool === true,
    didSendDeterministicApprovalPrompt:
      previous?.didSendDeterministicApprovalPrompt || attempt.didSendDeterministicApprovalPrompt,
    ...copyMessagingToolHistory(attempt, previous),
    successfulCronAdds: previous?.successfulCronAdds
      ? previous.successfulCronAdds + (attempt.successfulCronAdds ?? 0)
      : attempt.successfulCronAdds,
    acceptedSessionSpawns: previous
      ? [...(previous.acceptedSessionSpawns ?? []), ...(attempt.acceptedSessionSpawns ?? [])]
      : attempt.acceptedSessionSpawns,
    ...(previous?.asyncWorkStarted ||
    attempt.asyncWorkStarted ||
    hasAsyncActivity(attempt.toolMetas)
      ? { asyncWorkStarted: true as const }
      : {}),
  };
}

export type AttemptDeliveryState = ReturnType<typeof copyAttemptDeliveryState>;
