import { resolveAckReaction, shouldAckReaction } from "openclaw/plugin-sdk/channel-feedback";
import type { ClawdbotConfig } from "../runtime-api.js";
import { addReactionFeishu } from "./reactions.js";

const FEISHU_EMOJI_TYPE_PATTERN = /^[A-Za-z0-9_]+$/;

export function sendFeishuAckReaction(params: {
  cfg: ClawdbotConfig;
  agentId: string;
  accountId: string;
  accountAckReaction: string | undefined;
  messageId: string | undefined;
  isGroup: boolean;
  wasMentioned: boolean;
  log: (message: string) => void;
  trackTask?: (task: Promise<void>) => void;
}): void {
  const { cfg, accountId, messageId } = params;
  if (!messageId) {
    return;
  }
  const emojiType =
    params.accountAckReaction !== undefined
      ? params.accountAckReaction.trim()
      : resolveAckReaction(cfg, params.agentId);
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
