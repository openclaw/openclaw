import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getChannelStreamingConfigObject } from "../../channels/streaming-config-readers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import {
  isExecCompletionInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { isInternalMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";

export function isChannelStreamingModeOff(
  config: OpenClawConfig | undefined,
  channel: string | null | undefined,
  accountId?: string | null,
): boolean {
  const normalizedChannel = normalizeMessageChannel(channel);
  if (!normalizedChannel || isInternalMessageChannel(normalizedChannel)) {
    return false;
  }
  const channelsRecord = asOptionalObjectRecord(config?.channels);
  const channelConfig = asOptionalObjectRecord(channelsRecord?.[normalizedChannel]);
  if (!channelConfig) {
    return false;
  }
  const accounts = asOptionalObjectRecord(channelConfig.accounts);
  const rawAccountId = accountId?.trim();
  const normalizedAccountId = rawAccountId ? normalizeAccountId(rawAccountId) : undefined;
  const accountEntry =
    (rawAccountId ? asOptionalObjectRecord(accounts?.[rawAccountId]) : undefined) ??
    (normalizedAccountId ? asOptionalObjectRecord(accounts?.[normalizedAccountId]) : undefined);
  const accountMode = normalizeOptionalLowercaseString(
    getChannelStreamingConfigObject(accountEntry)?.mode,
  );
  if (accountMode !== undefined) {
    return accountMode === "off";
  }
  const channelMode = normalizeOptionalLowercaseString(
    getChannelStreamingConfigObject(channelConfig)?.mode,
  );
  return channelMode === "off";
}

export function resolveProgressCardVisibleInChat(params: {
  config?: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
  explicitVisibleInChat?: boolean;
  inputProvenance?: InputProvenance;
}): boolean | undefined {
  const channel = normalizeMessageChannel(params.channel);
  if (!channel || isInternalMessageChannel(channel)) {
    return true;
  }
  if (isChannelStreamingModeOff(params.config, channel, params.accountId)) {
    return false;
  }
  if (params.explicitVisibleInChat !== undefined) {
    return params.explicitVisibleInChat;
  }
  if (isExecCompletionInputProvenance(params.inputProvenance)) {
    return false;
  }
  return undefined;
}
