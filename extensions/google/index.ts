import {
  createLazyRuntimeModule,
  createLazyRuntimeSurface,
} from "openclaw/plugin-sdk/lazy-runtime";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildGoogleGeminiCliBackend } from "./cli-backend.js";
import { buildGoogleDecisionProvider } from "./decision-provider.js";
import { buildGoogleGeminiCliProvider } from "./gemini-cli-provider.js";
import {
  createGoogleImageGenerationProviderMetadata,
  createGoogleMediaUnderstandingProviderMetadata,
  createGoogleMusicGenerationProviderMetadata,
  createGoogleVertexMediaUnderstandingProviderMetadata,
  createGoogleVideoGenerationProviderMetadata,
} from "./generation-provider-metadata.js";
import { geminiMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";
import { registerGooglePlanChatPaste } from "./plan-chat-paste.js";
import { registerGooglePlanNodeRelay } from "./plan-node-relay.js";
import { buildGoogleProvider } from "./provider-registration.js";
import { buildGoogleRealtimeTranscriptionProvider } from "./realtime-transcription-provider-factory.js";
import { createLazyGoogleRealtimeVoiceProvider } from "./realtime-voice-lazy.js";
import { buildGoogleSpeechProvider } from "./speech-provider.js";
import { createGeminiWebSearchProvider } from "./src/gemini-web-search-provider.js";

const loadGoogleImageGenerationProvider = createLazyRuntimeSurface(
  () => import("./image-generation-provider.js"),
  (mod) => mod.googleImageGenerationProvider,
);

const loadGoogleMediaUnderstandingProvider = createLazyRuntimeSurface(
  () => import("./media-understanding-provider.js"),
  (mod) => mod.googleMediaUnderstandingProvider,
);

const loadGoogleVertexMediaUnderstandingProvider = createLazyRuntimeSurface(
  () => import("./media-understanding-provider.js"),
  (mod) => mod.googleVertexMediaUnderstandingProvider,
);

const loadGoogleMusicGenerationProvider = createLazyRuntimeSurface(
  () => import("./music-generation-provider.js"),
  (mod) => mod.googleMusicGenerationProvider,
);

const loadGoogleVideoGenerationProvider = createLazyRuntimeSurface(
  () => import("./video-generation-provider.js"),
  (mod) => mod.googleVideoGenerationProvider,
);

const loadResearch = createLazyRuntimeModule(() => import("./research-gateway.js"));

export default definePluginEntry({
  id: "google",
  name: "Google Plugin",
  description: "Bundled Google plugin",
  register(api) {
    registerGooglePlanNodeRelay(api);
    registerGooglePlanChatPaste(api);
    api.registerGatewayMethod(
      "google.research.v1",
      async (options) => (await loadResearch()).handleGoogleResearch(api, options),
      {
        scope: "operator.write",
        profileAccess: "required",
        sessionAccess: { mode: "write", allowOwnSessionScope: true, requiredTool: "deep_research" },
      },
    );
    api.registerCliBackend(buildGoogleGeminiCliBackend());
    api.registerProvider(buildGoogleGeminiCliProvider());
    api.registerProvider(buildGoogleProvider());
    api.registerDecisionProvider(buildGoogleDecisionProvider());
    api.registerEmbeddingProvider(geminiMemoryEmbeddingProviderAdapter);
    api.registerImageGenerationProvider({
      ...createGoogleImageGenerationProviderMetadata(),
      generateImage: async (req) => (await loadGoogleImageGenerationProvider()).generateImage(req),
    });
    api.registerMediaUnderstandingProvider({
      ...createGoogleMediaUnderstandingProviderMetadata(),
      transcribeAudio: async (...args) =>
        (await loadGoogleMediaUnderstandingProvider()).transcribeAudio(...args),
      describeVideo: async (...args) =>
        (await loadGoogleMediaUnderstandingProvider()).describeVideo(...args),
    });
    api.registerMediaUnderstandingProvider({
      ...createGoogleVertexMediaUnderstandingProviderMetadata(),
      transcribeAudio: async (...args) =>
        (await loadGoogleVertexMediaUnderstandingProvider()).transcribeAudio(...args),
    });
    api.registerMusicGenerationProvider({
      ...createGoogleMusicGenerationProviderMetadata(),
      generateMusic: async (req) => (await loadGoogleMusicGenerationProvider()).generateMusic(req),
    });
    api.registerRealtimeTranscriptionProvider(buildGoogleRealtimeTranscriptionProvider);
    api.registerRealtimeVoiceProvider(createLazyGoogleRealtimeVoiceProvider());
    api.registerSpeechProvider(buildGoogleSpeechProvider());
    api.registerVideoGenerationProvider({
      ...createGoogleVideoGenerationProviderMetadata(),
      generateVideo: async (req) => (await loadGoogleVideoGenerationProvider()).generateVideo(req),
    });
    api.registerWebSearchProvider(createGeminiWebSearchProvider());
  },
});
