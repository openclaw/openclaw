import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { applyMistralModelCompat } from "./api.js";
import { mistralMediaUnderstandingProvider } from "./media-understanding-provider.js";
import { mistralMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";
import { applyMistralConnectionConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { resolveThinkingProfile } from "./provider-policy-api.js";
import { buildMistralRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";

const PROVIDER_ID = "mistral";
export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Mistral Provider",
  description: "Official Mistral provider plugin",
  manifest,
  provider: {
    label: "Mistral",
    docsPath: "/providers/models",
    manifestAuth: { applyConfig: applyMistralConnectionConfig },
    extraAuth: [
      {
        id: "vibe",
        label: "Mistral Vibe",
        kind: "device_code",
        starterModel: "mistral/mistral-large-4-0",
        run: async (ctx) => (await import("./vibe-login.js")).runVibeLogin(ctx),
      },
    ],
    catalog: {
      discoveryMode: "strict",
      allowExplicitBaseUrl: true,
      liveModelDiscovery: true,
    },
    resolveThinkingProfile,
    matchesContextOverflowError: ({ errorMessage }) =>
      /\bmistral\b.*(?:input.*too long|token limit.*exceeded)/i.test(errorMessage),
    normalizeResolvedModel: ({ model }) => applyMistralModelCompat(model),
    ...buildProviderReplayFamilyHooks({ family: "mistral" }),
  },
  register(api) {
    api.registerEmbeddingProvider(mistralMemoryEmbeddingProviderAdapter);
    api.registerMediaUnderstandingProvider(mistralMediaUnderstandingProvider);
    api.registerRealtimeTranscriptionProvider(buildMistralRealtimeTranscriptionProvider);
  },
});
