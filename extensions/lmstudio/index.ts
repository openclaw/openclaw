import { sanitizeEmbeddingCacheHeaders } from "openclaw/plugin-sdk/embedding-provider-adapter";
import {
  createLazyRuntimeMethodBinder,
  createLazyRuntimeModule,
} from "openclaw/plugin-sdk/lazy-runtime";
import type { MemoryEmbeddingProviderAdapter } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderAuthContext,
  type ProviderAuthResult,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  CUSTOM_LOCAL_AUTH_MARKER,
  normalizeOptionalSecretInput,
} from "openclaw/plugin-sdk/provider-auth";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import lmstudioProviderDiscovery from "./provider-discovery.js";
import { createLmstudioChatStream, resolveLmstudioReplyLimit } from "./src/chat.js";
import { LMSTUDIO_LOCAL_API_KEY_PLACEHOLDER, LMSTUDIO_PROVIDER_LABEL } from "./src/defaults.js";
import {
  createLmstudioEmbeddingProvider,
  DEFAULT_LMSTUDIO_EMBEDDING_MODEL,
  normalizeLmstudioModel,
} from "./src/embedding-provider.js";
import {
  normalizeLmstudioConfiguredCatalogEntries,
  normalizeLmstudioProviderConfig,
} from "./src/models.js";
import { wrapLmstudioInferencePreload } from "./src/stream.js";

const lmstudioMemoryEmbeddingProviderAdapter: MemoryEmbeddingProviderAdapter = {
  id: "lmstudio",
  defaultModel: DEFAULT_LMSTUDIO_EMBEDDING_MODEL,
  transport: "remote",
  authProviderId: "lmstudio",
  resolveIndexModel: (model) => normalizeLmstudioModel(model),
  create: async (options) => {
    const providerId = options.provider?.trim() || "lmstudio";
    const { provider, client, requestedInstanceId } = await createLmstudioEmbeddingProvider({
      ...options,
      provider: providerId,
      fallback: "none",
    });
    const cacheKeyData = {
      provider: providerId,
      baseUrl: client.baseUrl,
      model: client.model,
      headers: sanitizeEmbeddingCacheHeaders(client.headers, ["authorization", "x-api-key"]),
    };
    return {
      provider,
      runtime: {
        id: "lmstudio",
        get inlineBatchTimeoutMs() {
          return resolveTimeoutMs(
            "plugin.lmstudio.embedding-inline-batch",
            10 * 60_000,
            options.config,
          );
        },
        cacheKeyData,
        // Older indexes used a mutable instance name. It can be reassigned,
        // so rebuild from source instead of reusing its vectors as an alias.
        ...(requestedInstanceId
          ? {
              indexRebuildFrom: {
                model: requestedInstanceId,
                cacheKeyData: { ...cacheKeyData, model: requestedInstanceId },
              },
            }
          : {}),
      },
    };
  },
};

function usesLmstudioChat(api: string) {
  return api === "openai-completions" || api === "anthropic-messages";
}

const PROVIDER_ID = "lmstudio";
const loadSetup = createLazyRuntimeModule(() => import("./src/setup.js"));
const setupMethod = createLazyRuntimeMethodBinder(loadSetup);

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "LM Studio Provider",
  description: "Bundled LM Studio provider plugin",
  register(api: OpenClawPluginApi) {
    api.registerEmbeddingProvider(lmstudioMemoryEmbeddingProviderAdapter);
    api.registerProvider({
      ...lmstudioProviderDiscovery,
      auth: [
        {
          id: "custom",
          label: LMSTUDIO_PROVIDER_LABEL,
          hint: "Connect to a running LM Studio server and use an already loaded model",
          kind: "custom",
          appGuidedSetup: {
            detectAvailability: setupMethod((setup) => setup.detectAppGuidedLmstudioAvailability),
            detect: async (ctx) => {
              const providerSetup = await loadSetup();
              const result = await providerSetup.prepareAppGuidedLmstudioSetup(ctx);
              if (!result?.defaultModel) {
                return null;
              }
              const provider = result.configPatch?.models?.providers?.[PROVIDER_ID];
              return {
                modelRef: result.defaultModel,
                detail: `${result.defaultModel.slice(`${PROVIDER_ID}/`.length)} at ${provider?.baseUrl ?? "LM Studio"}`,
              };
            },
            prepare: setupMethod((setup) => setup.prepareAppGuidedLmstudioSetup),
          },
          run: async (ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
            const providerSetup = await loadSetup();
            const suppliedApiKey =
              ctx.opts?.tokenProvider === PROVIDER_ID
                ? normalizeOptionalSecretInput(ctx.opts.token)
                : undefined;
            return await providerSetup.promptAndConfigureLmstudioInteractive({
              config: ctx.config,
              agentDir: ctx.agentDir,
              workspaceDir: ctx.workspaceDir,
              prompter: ctx.prompter,
              secretInputMode: ctx.secretInputMode,
              allowSecretRefPrompt: ctx.allowSecretRefPrompt,
              isRemote: ctx.isRemote,
              signal: ctx.signal,
              ...(suppliedApiKey
                ? {
                    suppliedApiKey,
                    requestedModelId: normalizeOptionalSecretInput(ctx.opts?.customModelId),
                  }
                : {}),
            });
          },
          validateNonInteractive: setupMethod((setup) => setup.validateLmstudioNonInteractive),
          runNonInteractive: setupMethod((setup) => setup.configureLmstudioNonInteractive),
        },
      ],
      shouldDeferSyntheticProfileAuth: ({ resolvedApiKey }) =>
        resolvedApiKey?.trim() === LMSTUDIO_LOCAL_API_KEY_PLACEHOLDER ||
        resolvedApiKey?.trim() === CUSTOM_LOCAL_AUTH_MARKER,
      normalizeConfig: ({ providerConfig }) => normalizeLmstudioProviderConfig(providerConfig),
      prepareDynamicModel: setupMethod((setup) => setup.prepareLmstudioDynamicModel),
      augmentModelCatalog: ({ config }) =>
        normalizeLmstudioConfiguredCatalogEntries(config?.models?.providers?.lmstudio?.models),
      resolveRequestOutputTokens: (model, options) =>
        usesLmstudioChat(model.api)
          ? resolveLmstudioReplyLimit(model, options.maxTokens)
          : undefined,
      createStreamFn: ({ model }) =>
        usesLmstudioChat(model.api) ? createLmstudioChatStream() : undefined,
      wrapStreamFn: wrapLmstudioInferencePreload,
      wrapSimpleCompletionStreamFn: (ctx) =>
        ctx.agentDir ? wrapLmstudioInferencePreload(ctx) : undefined,
      ...buildProviderToolCompatFamilyHooks("llamacpp-gbnf"),
      wizard: {
        setup: {
          choiceId: PROVIDER_ID,
          choiceLabel: "LM Studio",
          choiceHint: "Connect to a running LM Studio server and use an already loaded model",
          groupId: PROVIDER_ID,
          groupLabel: "LM Studio",
          groupHint: "Self-hosted open-weight models",
          methodId: "custom",
        },
        modelPicker: {
          label: "LM Studio (custom)",
          hint: "Detect models from LM Studio /api/v1/models",
          methodId: "custom",
        },
      },
    });
  },
});
