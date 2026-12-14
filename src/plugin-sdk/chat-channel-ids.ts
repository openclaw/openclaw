import { listBundledChannelCatalogEntries } from "../channels/bundled-channel-catalog-read.js";

const BUNDLED_CHAT_CHANNEL_ENTRIES = listBundledChannelCatalogEntries();

export const BUNDLED_CHAT_CHANNEL_IDS = Object.freeze(
  BUNDLED_CHAT_CHANNEL_ENTRIES.map((entry) => entry.id),
);

export const BUNDLED_CHAT_CHANNEL_ENVELOPE_PREFIXES = Object.freeze(
  (() => {
    const prefixes = new Map<string, string>();
    for (const entry of BUNDLED_CHAT_CHANNEL_ENTRIES) {
      for (const raw of [entry.id, entry.channel.label, ...entry.aliases]) {
        const value = raw?.trim();
        const key = value?.toLocaleLowerCase("en-US");
        if (value && key && !prefixes.has(key)) {
          prefixes.set(key, value);
        }
      }
    }
    return [...prefixes.values()];
  })(),
);
export type { ChatChannelId } from "../channels/ids.js";
