import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { normalizePersistedQueueMode } from "./normalize.js";
import { DEFAULT_QUEUE_CAP, DEFAULT_QUEUE_DEBOUNCE_MS, DEFAULT_QUEUE_DROP } from "./state.js";
import type { QueueSettings, ResolveQueueSettingsParams } from "./types.js";

export function normalizeQueueDebounce(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function readOwnChannelSetting<T>(
  record: Record<string, T> | undefined,
  key: string | undefined,
): T | undefined {
  return record && key && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function resolveQueueSettingsCore(params: ResolveQueueSettingsParams): QueueSettings {
  const channelKey = normalizeOptionalLowercaseString(params.channel);
  const queueCfg = params.cfg.messages?.queue;
  const resolvedMode =
    params.inlineMode ??
    normalizePersistedQueueMode(params.sessionEntry?.queueMode) ??
    readOwnChannelSetting(queueCfg?.byChannel, channelKey) ??
    queueCfg?.mode ??
    (channelKey === "slack" && normalizeChatType(params.chatType) === "direct"
      ? "followup"
      : "steer");
  const debounceRaw =
    params.inlineOptions?.debounceMs ??
    params.sessionEntry?.queueDebounceMs ??
    readOwnChannelSetting(queueCfg?.debounceMsByChannel, channelKey) ??
    params.pluginDebounceMs ??
    DEFAULT_QUEUE_DEBOUNCE_MS;
  const capRaw =
    params.inlineOptions?.cap ??
    params.sessionEntry?.queueCap ??
    queueCfg?.cap ??
    DEFAULT_QUEUE_CAP;
  const dropRaw =
    params.inlineOptions?.dropPolicy ??
    params.sessionEntry?.queueDrop ??
    queueCfg?.drop ??
    DEFAULT_QUEUE_DROP;
  return {
    mode: resolvedMode,
    debounceMs: Math.max(0, debounceRaw),
    cap: Math.max(1, Math.floor(capRaw)),
    dropPolicy: dropRaw,
  };
}
