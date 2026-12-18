import { defineSelfHostedOpenAICompatibleProvider } from "openclaw/plugin-sdk/provider-model-shared";
import {
  VLLM_DEFAULT_API_KEY_ENV_VAR,
  VLLM_DEFAULT_BASE_URL,
  VLLM_MODEL_PLACEHOLDER,
  VLLM_PROVIDER_LABEL,
} from "./api.js";
import { wrapVllmPriorityStream } from "./priority.js";
import { vllmOmniRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { normalizeVllmResolvedModel, wrapVllmProviderStream } from "./stream.js";
import { resolveThinkingProfile } from "./thinking-policy.js";

const provider = defineSelfHostedOpenAICompatibleProvider({
  id: "vllm",
  label: VLLM_PROVIDER_LABEL,
  hint: "Local/self-hosted OpenAI-compatible server",
  groupHint: "Local/self-hosted OpenAI-compatible",
  defaultBaseUrl: VLLM_DEFAULT_BASE_URL,
  apiKeyEnvVar: VLLM_DEFAULT_API_KEY_ENV_VAR,
  modelPlaceholder: VLLM_MODEL_PLACEHOLDER,
  modelDefaults(modelId, source) {
    if (
      modelId !== "mistralai/NemoChonk-Nano-95B-A7B-Preview" &&
      modelId !== "mistralai/NemoChonk-Flash-422B-A24B-Preview"
    ) {
      return undefined;
    }
    return {
      input: ["text", "image"],
      reasoning: true,
      thinkingLevelMap: {
        off: "low",
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
      compat: {
        defaultThinkingLevel: "high",
        ...(source === "discovery" && { thinkingRequired: true }),
        thinkingLevels: ["low", "high", "max"],
        supportsReasoningEffort: true,
        supportsDeveloperRole: false,
        requiresToolResultName: true,
      },
    };
  },
  overrides: {
    buildUnknownModelHint: ({ env }) =>
      env[VLLM_DEFAULT_API_KEY_ENV_VAR]?.trim()
        ? undefined
        : "Check the declared model ID or run `openclaw models list --refresh --provider vllm` for discovery. " +
          "If no key is configured for discovery, set VLLM_API_KEY.",
    resolveThinkingProfile,
    normalizeResolvedModel: normalizeVllmResolvedModel,
    resolveRequestOutputTokens: (_model, _options, transportLimit) => transportLimit,
    wrapStreamFn: wrapVllmProviderStream,
    wrapSimpleCompletionStreamFn: wrapVllmPriorityStream,
  },
});

export default {
  ...provider,
  register(api: Parameters<typeof provider.register>[0]) {
    provider.register(api);
    api.registerRealtimeVoiceProvider(vllmOmniRealtimeVoiceProvider);
  },
};
