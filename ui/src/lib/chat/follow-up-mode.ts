import { asOptionalRecord as record } from "@openclaw/normalization-core/record-coerce";
import type { QueueMode } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { normalizeQueueMode } from "../../../../src/auto-reply/reply/queue/normalize.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../../src/utils/message-channel-constants.js";
import { normalizeChatFollowUpModeOverride, type ChatFollowUpMode } from "../../app/settings.js";

export type ControlUiFollowUpMode = ChatFollowUpMode | Exclude<QueueMode, "steer">;

function normalizedQueueMode(value: unknown): QueueMode | undefined {
  return typeof value === "string" ? normalizeQueueMode(value) : undefined;
}

export function resolveControlUiServerQueueMode(
  runtimeConfig: unknown,
  sources: {
    configNeedsApply?: boolean;
    effectiveMode?: unknown;
    sessionMetadataLoaded?: boolean;
    sessionMode?: unknown;
  } = {},
): QueueMode | undefined {
  const config = record(runtimeConfig);
  const messages = record(config?.messages);
  const queue = record(messages?.queue);
  const byChannel = record(queue?.byChannel);
  const configuredMode =
    normalizedQueueMode(byChannel?.[INTERNAL_MESSAGE_CHANNEL]) ?? normalizedQueueMode(queue?.mode);
  const effectiveMode = normalizedQueueMode(sources.effectiveMode);
  const sessionMode = normalizedQueueMode(sources.sessionMode);
  if (sessionMode) {
    return sessionMode;
  }
  if (sources.configNeedsApply) {
    return effectiveMode;
  }
  if (!effectiveMode && (sources.sessionMetadataLoaded === false || !config)) {
    return undefined;
  }
  return configuredMode ?? effectiveMode ?? "steer";
}

export function resolveControlUiFollowUpMode(
  override: unknown,
  serverMode: QueueMode | undefined,
): ControlUiFollowUpMode | undefined {
  return (
    normalizeChatFollowUpModeOverride(override) ?? (serverMode === "steer" ? "queue" : serverMode)
  );
}

export function chatFollowUpQueueMode(
  mode: ControlUiFollowUpMode | undefined,
): QueueMode | undefined {
  return mode === "queue" ? "steer" : mode === "steer" ? "interrupt" : mode;
}
