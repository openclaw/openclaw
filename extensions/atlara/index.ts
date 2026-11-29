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
    // GET /v1/models lists every model enabled for the workspace, IDs only, including image,
    // audio and embedding models. An ID the manifest does not publish stays out of default
    // pickers until the catalog describes it; typed and configured refs still run.
    catalog: {
      liveModelDiscovery: { unknownModelChatEvidence: "unlikely" },
      discoveryMode: "strict",
    },
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
  },
});
