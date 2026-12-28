import type { PluginCapabilityCatalog } from "openclaw/plugin-sdk/plugin-entry";
import { buildPlivoSpeechProvider } from "./speech-provider.js";

export default {
  speechProviders: [buildPlivoSpeechProvider()],
} satisfies PluginCapabilityCatalog;
