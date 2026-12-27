import { hasUnansweredSteeredUserInput } from "../../../sessions/reply-operation-steered-input.js";
import { visibleMessagingToolEvidence } from "../../embedded-agent-messaging-evidence.js";
import { MAX_MESSAGING_HISTORY_ENTRIES } from "../../embedded-agent-messaging-history.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import { hasAsyncActivity } from "./attempt-terminal-evidence.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function copyAttemptDeliveryState(
  attempt: EmbeddedRunAttemptWithReceiptEvidence & { asyncWorkStarted?: true },
  previous?: Partial<EmbeddedRunAttemptResult> & { asyncWorkStarted?: true },
  replyOperation?: object,
) {
  const append = <T>(current: T[], before: T[] | undefined): T[] =>
    previous ? [...(before ?? []), ...current].slice(-MAX_MESSAGING_HISTORY_ENTRIES) : current;
  const prior = previous?.sourceReplyDeliveryState;
  const segments = attempt.answerSegments ?? [];
  const first = segments[0];
  let sourceReplyDeliveryState = attempt.sourceReplyDeliveryState ?? prior;
  if (prior === "delivered") {
    if (first || hasUnansweredSteeredUserInput(replyOperation)) {
      sourceReplyDeliveryState = attempt.sourceReplyDeliveryState ?? "missing";
    } else if (sourceReplyDeliveryState === "missing") {
      sourceReplyDeliveryState = prior;
    }
  }
  return {
    latestMcpAppChannelView: attempt.latestMcpAppChannelView ?? previous?.latestMcpAppChannelView,
    latestMcpConnectAction: attempt.latestMcpConnectAction ?? previous?.latestMcpConnectAction,
    didSendViaMessagingTool: previous?.didSendViaMessagingTool || attempt.didSendViaMessagingTool,
    sourceReplyDelivered: previous?.sourceReplyDelivered || attempt.sourceReplyDelivered,
    sourceReplyDeliveryState,
    ...(prior === "delivered" && first && first.sourceReplyDeliveryState !== "pending"
      ? {
          answerSegments: [
            { ...first, sourceReplyDeliveryState: "delivered" as const },
            ...segments.slice(1),
          ],
        }
      : {}),
    didDeliverSourceReplyViaMessageTool:
      previous?.didDeliverSourceReplyViaMessageTool === true ||
      attempt.didDeliverSourceReplyViaMessageTool === true,
    didSendDeterministicApprovalPrompt:
      previous?.didSendDeterministicApprovalPrompt || attempt.didSendDeterministicApprovalPrompt,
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
