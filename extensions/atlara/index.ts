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
    // Static on purpose: GET /v1/models lists every model enabled for the workspace,
    // including image, audio and embedding models, which are not chat models.
    catalog: {},
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
  },
});
