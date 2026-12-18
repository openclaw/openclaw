import { defineOpenAICompatibleDecisionPluginEntry } from "openclaw/plugin-sdk/provider-entry";

export default defineOpenAICompatibleDecisionPluginEntry({
  id: "celeris",
  name: "Celeris Decision Provider",
  description: "Native typed decisions through Celeris's Decisions API.",
  label: "Celeris",
  docsPath: "/providers/celeris",
  envVar: "CELERIS_API_KEY",
  optionKey: "celerisApiKey",
  flagName: "--celeris-api-key",
  modelId: "celeris-1.1-decision",
  defaultBaseUrl: "https://inference.celeris.ai/celeris-1-decision/v1",
  maxScoreCriteriaLength: 64,
});
