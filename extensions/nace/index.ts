import { defineOpenAICompatibleDecisionPluginEntry } from "openclaw/plugin-sdk/provider-entry";

export default defineOpenAICompatibleDecisionPluginEntry({
  id: "nace",
  name: "Nace Decision Provider",
  description: "Native typed decisions through Nace's Decisions API.",
  label: "Nace",
  docsPath: "/providers/nace",
  envVar: "NACE_API_KEY",
  optionKey: "naceApiKey",
  flagName: "--nace-api-key",
  modelId: "drex-max-v1.1",
  defaultBaseUrl: "https://console.nace.ai/v1",
  maxScoreCriteriaLength: 255,
});
