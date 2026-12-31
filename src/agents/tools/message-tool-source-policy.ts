import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import { MessageActionDeniedError } from "../../infra/outbound/message-action-denial.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";

export function resolveSourceReplySinkDeliveryMode(
  provider: string | undefined,
  configuredMode: SourceReplyDeliveryMode | undefined,
): SourceReplyDeliveryMode | undefined {
  return normalizeMessageChannel(provider) === INTERNAL_MESSAGE_CHANNEL
    ? "message_tool_only"
    : configuredMode;
}

export function enforceTrustedTurnExplicitAccount(params: {
  explicitAccountId?: string;
  selectedChannels: Array<string | undefined>;
  trustedCurrentChannel?: string;
  trustedRequesterAccountId?: string;
  hasTrustedTurnContext: boolean;
}): void {
  if (!params.explicitAccountId || !params.hasTrustedTurnContext) {
    return;
  }
  const trustedCurrentChannel = normalizeMessageChannel(params.trustedCurrentChannel);
  if (!trustedCurrentChannel) {
    throw new MessageActionDeniedError(
      "Trusted current account is missing its channel identity.",
      "message_trusted_account_context_missing",
      "message-account:trusted-turn",
    );
  }
  const includesTrustedCurrentChannel = params.selectedChannels.some(
    (channel) => normalizeMessageChannel(channel) === trustedCurrentChannel,
  );
  if (!includesTrustedCurrentChannel) {
    return;
  }
  if (normalizeOptionalAccountId(params.trustedRequesterAccountId) !== params.explicitAccountId) {
    throw new MessageActionDeniedError(
      "Explicit account does not match the trusted current account.",
      "message_account_mismatch",
      "message-account:trusted-turn",
    );
  }
}
