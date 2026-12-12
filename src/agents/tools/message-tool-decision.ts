/** Exact-run decision receipts for message-tool boundaries without a durable owner. */
import { recordMessageActionDecision } from "../../audit/message-action-decision.js";
import type { PreparedMessageToolCatalog } from "../../channels/plugins/message-action-discovery.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import { MessageActionDeniedError } from "../../infra/outbound/message-action-denial.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

export function resolveTrustedDecisionChannel(
  raw: string | null | undefined,
  catalog: PreparedMessageToolCatalog | undefined,
): string | undefined {
  const channel = normalizeMessageChannel(raw);
  if (!channel) {
    return undefined;
  }
  return channel === INTERNAL_MESSAGE_CHANNEL || catalog?.getChannel(channel) ? channel : undefined;
}

type Decision = Omit<
  Parameters<typeof recordMessageActionDecision>[0],
  "token" | "actionId" | "action" | "channel"
>;

export function createMessageToolDecisionRecorder(params: {
  actionId: string;
  action: string;
  channel?: string;
}) {
  const token = getGatewayToolCallerIdentity()?.executionIdentityToken;
  const { channel: sourceChannel, ...decisionIdentity } = params;
  const recordWithChannel = (decision: Decision, channel: string | undefined) =>
    recordMessageActionDecision({
      token,
      ...decisionIdentity,
      ...(channel ? { channel } : {}),
      ...decision,
    });
  const record = (decision: Decision) => recordWithChannel(decision, sourceChannel);
  const recordSuppression = (reasonCode: string, summary: string, code: string, text: string) =>
    record({
      outcome: "not-applicable",
      reasonCode,
      coverageState: "attribution-only",
      summary,
      remediation: [{ code, text }],
    });
  const recordTypedDenial = (
    error: unknown,
    channel = sourceChannel,
    receiptDiscriminator?: string,
  ): void => {
    if (!(error instanceof MessageActionDeniedError)) {
      return;
    }
    recordWithChannel(
      {
        outcome: "denied",
        reasonCode: error.reasonCode,
        coverageState: "enforced",
        policyRefs: [error.policyRef],
        summary: "Message action was denied before platform delivery.",
        remediation: [
          {
            code: "correct_message_action_request",
            text: "Correct the target or policy violation described by the tool error, then retry.",
          },
        ],
        receiptDiscriminator,
      },
      channel,
    );
  };
  return {
    executionIdentityToken: token,
    recordTypedDenial,
    runBoundary<T>(operation: () => T): T {
      try {
        return operation();
      } catch (error) {
        recordTypedDenial(error);
        throw error;
      }
    },
    async runBoundaryAsync<T>(operation: () => Promise<T>): Promise<T> {
      try {
        return await operation();
      } catch (error) {
        recordTypedDenial(error);
        throw error;
      }
    },
    recordTurnCapabilityInactive() {
      record({
        outcome: "denied",
        reasonCode: "message_turn_capability_inactive",
        coverageState: "enforced",
        policyRefs: ["message-turn-capability:active"],
        summary: "Message action was denied because its turn capability was no longer active.",
        remediation: [
          {
            code: "start_new_message_turn",
            text: "Start a new admitted turn before retrying this message action.",
          },
        ],
      });
    },
    recordVisibleTextSuppressed(reasonCode: string) {
      recordSuppression(
        `message_suppressed_${reasonCode}`,
        "Outbound text was intentionally suppressed before delivery.",
        "provide_new_message_content",
        "Provide message content that is not copied runtime or inbound metadata.",
      );
    },
    recordPollVoteEchoSuppressed() {
      recordSuppression(
        "message_suppressed_poll_vote_echo",
        "Outbound text was intentionally suppressed because it repeated a poll vote.",
        "provide_non_duplicate_message",
        "Only send follow-up text when it adds information beyond the recorded poll vote.",
      );
    },
    recordNoReplyControlTokenSuppressed() {
      recordSuppression(
        "message_suppressed_no_reply_control_token",
        "Outbound text was intentionally suppressed because it was only the NO_REPLY control token.",
        "end_turn_without_sending",
        "NO_REPLY is a private final-answer token. End the turn without a send instead of sending it.",
      );
    },
    recordActionResult(result: MessageActionResult, trustedChannel?: string) {
      if (
        result.kind !== "action" &&
        result.kind !== "poll" &&
        (result.kind !== "send" || (result.handledBy !== "internal-source" && !result.dryRun))
      ) {
        return;
      }
      recordWithChannel(
        {
          outcome: result.dryRun ? "not-applicable" : "allowed",
          reasonCode: result.dryRun ? "message_action_dry_run" : "message_action_completed",
          coverageState: "attribution-only",
          summary: result.dryRun
            ? "Message action was prepared without platform delivery."
            : "Portable message action completed through its action owner.",
          remediation: result.dryRun
            ? [
                {
                  code: "run_message_action",
                  text: "Remove dry-run mode to perform the message action.",
                },
              ]
            : [],
        },
        trustedChannel,
      );
    },
  };
}
