export { PLUGIN_MANIFEST_CONTRACT_KEYS } from "../../packages/plugin-package-contract/src/capabilities.js";

export const CONVERSATION_ACCESS_SURFACE_ENTRY = "conversationAccess: read";

export const TRANSCRIPT_SOURCE_LOCATOR_FIELDS = [
  "accountId",
  "guildId",
  "channelId",
  "meetingUrl",
] as const;
