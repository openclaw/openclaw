import { createChannelReplayGuard } from "openclaw/plugin-sdk/persistent-dedupe";

const MATTERMOST_SLASH_PICKER_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const MATTERMOST_SLASH_PICKER_REPLAY_MEMORY_MAX_ENTRIES = 5_000;
const MATTERMOST_SLASH_PICKER_REPLAY_STATE_MAX_ENTRIES = 10_000;
const MATTERMOST_SLASH_PICKER_REPLAY_NAMESPACE_PREFIX = "mattermost.slash-picker-replay";

export type MattermostSlashPickerReplayEvent = {
  accountId: string;
  triggerId?: string | undefined;
};

function buildMattermostSlashPickerReplayKey(
  event: MattermostSlashPickerReplayEvent,
): string | null {
  const accountId = event.accountId.trim();
  const triggerId = event.triggerId?.trim();
  if (!accountId || !triggerId) {
    return null;
  }
  return JSON.stringify(["mattermost", "slash-picker", accountId, triggerId]);
}

export const mattermostSlashPickerReplayGuard =
  createChannelReplayGuard<MattermostSlashPickerReplayEvent>({
    dedupe: {
      pluginId: "mattermost",
      namespacePrefix: MATTERMOST_SLASH_PICKER_REPLAY_NAMESPACE_PREFIX,
      ttlMs: MATTERMOST_SLASH_PICKER_REPLAY_TTL_MS,
      memoryMaxSize: MATTERMOST_SLASH_PICKER_REPLAY_MEMORY_MAX_ENTRIES,
      stateMaxEntries: MATTERMOST_SLASH_PICKER_REPLAY_STATE_MAX_ENTRIES,
    },
    buildReplayKey: buildMattermostSlashPickerReplayKey,
  });
