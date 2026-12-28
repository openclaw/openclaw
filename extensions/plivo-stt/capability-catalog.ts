import type { PluginCapabilityCatalogHostEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildMaynaRealtimeTranscriptionProvider } from "./mayna-realtime-transcription-provider.js";

export default ((context) => ({
  realtimeTranscriptionProviders: [buildMaynaRealtimeTranscriptionProvider(context)],
})) satisfies PluginCapabilityCatalogHostEntry;
