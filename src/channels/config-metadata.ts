export const CHANNEL_CONFIG_METADATA_KEYS: ReadonlySet<string> = new Set([
  "defaults",
  "modelByChannel",
]);

export function isChannelConfigMetadataKey(value: string): boolean {
  return CHANNEL_CONFIG_METADATA_KEYS.has(value.trim());
}
