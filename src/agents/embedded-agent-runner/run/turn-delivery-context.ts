import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import { resolveSourceReplyDeliveryMode } from "../../../auto-reply/reply/source-reply-delivery-mode.js";
import {
  buildMessageToolFinalityGuidance,
  buildMessageToolTargetGuidance,
} from "../../../auto-reply/source-reply-delivery-mode.js";
import type { ChatType } from "../../../channels/chat-type.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import { chatReply } from "../../../shared/chat-reply-guidance.js";
import type { RuntimeContextFragment } from "../../internal-runtime-context.js";

type TurnDeliveryFacts = {
  config?: OpenClawConfig;
  sessionKey?: string;
  chatType?: ChatType;
  channel?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  messageToolFinalByDefault?: boolean;
};

/**
 * Delivery facts the cached system prompt is built from. They depend only on the
 * session and config, so every turn kind shares one prompt prefix.
 */
export function resolveSessionPromptDelivery(facts: TurnDeliveryFacts): {
  sourceReplyDeliveryMode: SourceReplyDeliveryMode;
  requireExplicitMessageTarget: boolean;
} {
  return {
    sourceReplyDeliveryMode: facts.config
      ? resolveSourceReplyDeliveryMode({
          cfg: facts.config,
          ctx: { ChatType: facts.chatType, Provider: facts.channel, Surface: facts.channel },
        })
      : "automatic",
    requireExplicitMessageTarget: isSubagentSessionKey(facts.sessionKey),
  };
}

/** States this turn's delivery rules where they differ from the session's cached prompt. */
export function buildTurnDeliveryContextFragments(
  facts: TurnDeliveryFacts & { messageToolAvailable: boolean },
): RuntimeContextFragment[] {
  const session = resolveSessionPromptDelivery(facts);
  const turnMode = facts.sourceReplyDeliveryMode ?? "automatic";
  const lines: string[] = [];
  if (turnMode !== session.sourceReplyDeliveryMode) {
    lines.push(
      turnMode === "message_tool_only"
        ? facts.messageToolAvailable
          ? `${chatReply.toolOnly} ${chatReply.send} ${chatReply.reaction}`
          : chatReply.unavailable
        : [chatReply.automatic, facts.messageToolAvailable ? chatReply.dedup : undefined]
            .filter(Boolean)
            .join(" "),
    );
  }
  if (facts.messageToolAvailable) {
    const requireExplicitTarget =
      facts.requireExplicitMessageTarget ?? session.requireExplicitMessageTarget;
    if (requireExplicitTarget !== session.requireExplicitMessageTarget) {
      lines.push(
        requireExplicitTarget ? buildMessageToolTargetGuidance(true) : chatReply.unknownTarget,
      );
    }
    const finality = buildMessageToolFinalityGuidance(facts.messageToolFinalByDefault);
    if (finality) {
      lines.push(finality);
    }
  }
  return lines.length > 0 ? [{ kind: "runtime-instruction", text: lines.join("\n") }] : [];
}
