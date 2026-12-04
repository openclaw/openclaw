import {
  buildSelfHostedProviderAuthHint,
  defineSelfHostedOpenAICompatibleProvider,
} from "openclaw/plugin-sdk/provider-model-shared";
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
  overrides: {
    buildUnknownModelHint: (ctx) =>
      buildSelfHostedProviderAuthHint(
        ctx,
        "vLLM requires authentication to be registered as a provider. " +
          'Set VLLM_API_KEY (any value works) or run "openclaw configure". ' +
          "See: https://docs.openclaw.ai/providers/vllm",
      ),
    resolveThinkingProfile,
    normalizeResolvedModel: normalizeVllmResolvedModel,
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
