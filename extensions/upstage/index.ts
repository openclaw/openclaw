import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { UPSTAGE_DEFAULT_MODEL_REF } from "./models.js";
import { applyUpstageConnectionConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildUpstageProvider } from "./provider-catalog.js";

const PROVIDER_ID = "upstage";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Upstage Provider",
  description: "Official Upstage provider plugin",
  manifest,
  provider: {
    label: "Upstage",
    docsPath: "/providers/upstage",
    manifestAuth: {
      defaultModel: UPSTAGE_DEFAULT_MODEL_REF,
      applyConfig: applyUpstageConnectionConfig,
      noteTitle: "Upstage",
      noteMessage: "Manage API keys at https://console.upstage.ai/api-keys",
    },
    catalog: {
      buildProvider: buildUpstageProvider,
      allowExplicitBaseUrl: true,
    },
    ...buildProviderReplayFamilyHooks({
      family: "openai-compatible",
      dropReasoningFromHistory: false,
    }),
    ...buildProviderToolCompatFamilyHooks("openai"),
  },
});
