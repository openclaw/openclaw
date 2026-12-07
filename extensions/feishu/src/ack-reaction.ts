import { resolveAckReaction, shouldAckReaction } from "openclaw/plugin-sdk/channel-feedback";
import type { ClawdbotConfig } from "../runtime-api.js";
import { addReactionFeishu } from "./reactions.js";

/** Feishu reactions take emoji_type names such as `OK` or `THUMBSUP`, not Unicode emoji. */
const FEISHU_EMOJI_TYPE_PATTERN = /^[A-Za-z0-9_]+$/;

/**
 * Acknowledge an admitted inbound message with the shared ack reaction contract.
 *
 * The reaction stays on the message, as on other channels. A failed send is logged and never
 * delays or blocks the reply.
 */
export function sendFeishuAckReaction(params: {
  cfg: ClawdbotConfig;
  agentId: string;
  accountId: string;
  /** Merged account and channel `ackReaction`, from the account Feishu already resolved. */
  accountAckReaction: string | undefined;
  /** Real inbound message ID; undefined for synthetic turns that have no user message. */
  messageId: string | undefined;
  isGroup: boolean;
  wasMentioned: boolean;
  log: (message: string) => void;
  /** Registers the request with the account lifecycle so a stop or reload drains it. */
  trackTask?: (task: Promise<void>) => void;
}): void {
  const { cfg, accountId, messageId } = params;
  if (!messageId) {
    return;
  }
  // The merged account config already selected the authored account key, which can differ
  // from the normalized account ID (`sales.eu` vs `sales-eu`).
  const emojiType =
    params.accountAckReaction !== undefined
      ? params.accountAckReaction.trim()
      : resolveAckReaction(cfg, params.agentId);
  // Unicode values, including the shared default and identity emoji, cannot be sent to Feishu,
  // so unconfigured accounts keep sending no acknowledgment.
  if (!FEISHU_EMOJI_TYPE_PATTERN.test(emojiType)) {
    return;
  }
  const shouldAck = shouldAckReaction({
    scope: cfg.messages?.ackReactionScope,
    isDirect: !params.isGroup,
    isGroup: params.isGroup,
    isMentionableGroup: params.isGroup,
    canDetectMention: params.isGroup,
    effectiveWasMentioned: params.wasMentioned,
  });
  if (!shouldAck) {
    return;
  }
  const request = addReactionFeishu({ cfg, messageId, emojiType, accountId }).then(
    () => undefined,
    (err: unknown) => {
      params.log(
        `feishu[${accountId}]: ack reaction failed for message ${messageId}: ${String(err)}`,
      );
    },
  );
  params.trackTask?.(request);
}
