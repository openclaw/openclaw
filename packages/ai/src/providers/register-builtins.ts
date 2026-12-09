// Built-in provider registration installs lazy protocol adapters.
import type { ApiProvider, ApiRegistry } from "../api-registry.js";
import type {
  Api,
  AssistantMessage,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
} from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { projectProviderError, type ProviderErrorProjection } from "../utils/provider-error.js";
import { createZeroUsage } from "../utils/usage.js";

type ProviderStreams<TApi extends Api, TOptions extends StreamOptions> = Omit<
  ApiProvider<TApi, TOptions>,
  "api"
>;

type RegisterBuiltIn = (registry: ApiRegistry) => void;

/** Source id used for built-in API provider registrations. */
export const BUILT_IN_API_PROVIDER_SOURCE_ID = "core:built-in";

// Provider modules load on first use, while callers still receive a stream synchronously.
function createLazyStream<TApi extends Api, TOptions extends StreamOptions, TStreams>(
  load: () => Promise<TStreams>,
  select: (streams: TStreams) => StreamFunction<TApi, TOptions>,
): StreamFunction<TApi, TOptions> {
  return (model, context, options) => {
    const outer = new AssistantMessageEventStream();
    load()
      .then(async (streams) => {
        for await (const event of select(streams)(model, context, options)) {
          outer.push(event);
        }
        outer.end();
      })
      .catch((error: unknown) => {
        const lazyLoadSignal = options?.signal;
        const message: AssistantMessage & ProviderErrorProjection = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: createZeroUsage(),
          ...projectProviderError(error, lazyLoadSignal),
          timestamp: Date.now(),
        };
        outer.push({ type: "error", reason: message.stopReason, error: message });
        outer.end(message);
      });
    return outer;
  };
}

function createLazyRegistration<TApi extends Api, TOptions extends StreamOptions, TModule>(
  api: TApi,
  importModule: () => Promise<TModule>,
  select: (module: TModule) => ProviderStreams<TApi, TOptions>,
  toolSchemaProfile?: ApiProvider["toolSchemaProfile"],
): RegisterBuiltIn {
  let streamsPromise: Promise<ProviderStreams<TApi, TOptions>> | undefined;
  const load = () => (streamsPromise ??= importModule().then(select));
  const stream = createLazyStream(load, (streams) => streams.stream);
  const streamSimple = createLazyStream<TApi, SimpleStreamOptions, ProviderStreams<TApi, TOptions>>(
    load,
    (streams) => streams.streamSimple,
  );
  return (registry) => {
    registry.registerApiProvider(
      { api, stream, streamSimple, toolSchemaProfile },
      BUILT_IN_API_PROVIDER_SOURCE_ID,
    );
  };
}

const registerBuiltIns: RegisterBuiltIn[] = [
  // Registration is transport-free; each lazy adapter owns its fetch or construction unwrap.
  createLazyRegistration(
    "anthropic-messages",
    () => import("./anthropic.js"),
    (module) => ({ stream: module.streamAnthropic, streamSimple: module.streamSimpleAnthropic }),
  ),
  createLazyRegistration(
    "openai-completions",
    () => import("./openai-completions.js"),
    (module) => ({
      stream: module.streamOpenAICompletions,
      streamSimple: module.streamSimpleOpenAICompletions,
    }),
  ),
  createLazyRegistration(
    "mistral-conversations",
    () => import("./mistral.js"),
    (module) => ({ stream: module.streamMistral, streamSimple: module.streamSimpleMistral }),
  ),
  createLazyRegistration(
    "openai-responses",
    () => import("./openai-responses.js"),
    (module) => ({
      stream: module.streamOpenAIResponses,
      streamSimple: module.streamSimpleOpenAIResponses,
    }),
  ),
  createLazyRegistration(
    "azure-openai-responses",
    () => import("./azure-openai-responses.js"),
    (module) => ({
      stream: module.streamAzureOpenAIResponses,
      streamSimple: module.streamSimpleAzureOpenAIResponses,
    }),
  ),
  createLazyRegistration(
    "openai-chatgpt-responses",
    () => import("./openai-chatgpt-responses.js"),
    (module) => ({
      stream: module.streamOpenAICodexResponses,
      streamSimple: module.streamSimpleOpenAICodexResponses,
    }),
  ),
  createLazyRegistration(
    "google-generative-ai",
    () => import("./google.js"),
    (module) => ({ stream: module.streamGoogle, streamSimple: module.streamSimpleGoogle }),
    "gemini-json-schema",
  ),
  createLazyRegistration(
    "google-interactions",
    () => import("./google-interactions.js"),
    (module) => ({
      stream: module.streamGoogleInteractions,
      streamSimple: module.streamSimpleGoogleInteractions,
    }),
    "gemini-json-schema",
  ),
  createLazyRegistration(
    "google-vertex",
    () => import("./google-vertex.js"),
    (module) => ({
      stream: module.streamGoogleVertex,
      streamSimple: module.streamSimpleGoogleVertex,
    }),
    "gemini-json-schema",
  ),
];

/** Registers every built-in API provider in one runtime registry. */
export function registerBuiltInApiProviders(registry: ApiRegistry): void {
  for (const register of registerBuiltIns) {
    register(registry);
  }
}

/** Restores the built-in provider registry state for tests. */
export function resetApiProviders(registry: ApiRegistry): void {
  registry.unregisterApiProviders(BUILT_IN_API_PROVIDER_SOURCE_ID);
  registerBuiltInApiProviders(registry);
}
