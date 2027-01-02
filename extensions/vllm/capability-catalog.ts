import type { PluginCapabilityCatalogHostEntry } from "openclaw/plugin-sdk/plugin-entry";
import { vllmOmniRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const catalog: PluginCapabilityCatalogHostEntry = () => ({
  realtimeVoiceProviders: [vllmOmniRealtimeVoiceProvider],
});

export default catalog;
