import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { applyAtlaraConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export default defineSingleProviderPluginEntry({
  id: "atlara",
  name: "Atlara Provider",
  description: "Atlara model provider",
  manifest,
  provider: {
    label: "Atlara",
    docsPath: "/providers/atlara",
    manifestAuth: { applyConfig: applyAtlaraConfig },
    // GET /v1/models lists every model enabled for the workspace. Each row declares its
    // `model_type` (chat, embedding, image or transcription), and chat rows carry
    // `context_length` and `architecture.input_modalities`, so the shared live-model
    // normalization keeps non-chat rows out of chat pickers without a provider hint.
    catalog: {
      liveModelDiscovery: true,
      discoveryMode: "strict",
    },
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
  },
});
