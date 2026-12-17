import { createChannelReplayGuard } from "openclaw/plugin-sdk/persistent-dedupe";

// Native /oc_model and /oc_models callbacks carry a stable trigger_id. Claim it
// before catalog work so a provider retry of the same authenticated callback
// cannot publish a second picker; commit after visible delivery and release
// pre-delivery failures so a genuine retry can still run.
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
