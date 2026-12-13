import type { AgentCommandDeliveryResult } from "../../agents/command/delivery-result.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { resolveChannelAccountEntry } from "../../routing/account-lookup.js";
import { resolveModelOverridePolicy } from "../../tts/tts-settings.js";

/** The batch voice caller joins these completed answers for one synthesis request. */
export function resolveDiscordVoiceReply(
  result: AgentCommandDeliveryResult,
  cfg: OpenClawConfig,
  accountId: string | undefined,
): AgentCommandDeliveryResult {
  const channel = cfg.channels?.discord;
  const account = resolveChannelAccountEntry(
    channel?.accounts,
    normalizeAccountId(accountId),
    "discord",
  );
  const voice = account?.voice ?? channel?.voice;
  if (
    voice?.mode !== "stt-tts" ||
    !resolveModelOverridePolicy({
      ...cfg.tts?.modelOverrides,
      ...voice.tts?.modelOverrides,
    }).allowText
  ) {
    return result;
  }

  return {
    ...result,
    payloads: result.payloads.map((payload) => {
      const text = getReplyPayloadMetadata(payload)?.tts?.text;
      return text === undefined ? payload : copyReplyPayloadMetadata(payload, { ...payload, text });
    }),
  };
}
