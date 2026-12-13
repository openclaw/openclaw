import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-entry-contract";
import { discordVoiceTranscriptsSourceProvider } from "./src/voice/transcripts-source.js";

export function registerDiscordTranscriptSourceProvider(api: OpenClawPluginApi): void {
  api.registerTranscriptSourceProvider(discordVoiceTranscriptsSourceProvider);
}
