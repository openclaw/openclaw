import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { MediaUnderstandingProvider } from "openclaw/plugin-sdk/media-understanding";
import type {
  OpenClawPluginApi,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderToolCompatFamilyHooks } from "openclaw/plugin-sdk/provider-tools";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { llamaCppProviderDiscovery } from "../provider-discovery.js";
import {
  DEFAULT_LLAMA_CPP_MODEL_REVISION,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  LLAMA_CPP_HF_PREFIX,
  LLAMA_CPP_PROVIDER_ID,
  LLAMA_CPP_PROVIDER_LABEL,
  resolveLlamaCppPresetPath,
} from "./defaults.js";
import { LLAMA_CPP_SERVER, LLAMA_SERVER_DEFAULT_ORIGIN } from "./external-server/defaults.js";
import { createLlamaServerAuthMethod } from "./external-server/registration.js";
import { findLlamaCppModelRecipe } from "./model-catalog.js";
import { isLlamaCppModelCacheError } from "./runtime-error.js";

function wrapLlamaCppStream(ctx: ProviderWrapStreamFnContext): StreamFn | undefined {
  const providerConfig = ctx.config?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const selectedModel = ctx.model;
  if (providerConfig?.localService && !selectedModel) {
    return undefined;
  }
  return async (...args) => {
    const { wrapLlamaServerStream } = await import("./external-server/stream.js");
    const send = wrapLlamaServerStream(ctx);
    if (providerConfig?.localService && selectedModel) {
      const { ensureManagedLlamaServerForChat } = await import("./managed-server.js");
      const signal = args[2]?.signal;
      signal?.throwIfAborted();
      const disableDraft = await ensureManagedLlamaServerForChat({
        config: ctx.config,
        provider: providerConfig,
        model: selectedModel,
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      if (disableDraft) {
        const stream = await send(...args);
        const iterator = stream[Symbol.asyncIterator]();
        const first = await iterator.next();
        if (
          !first.done &&
          first.value.type === "error" &&
          first.value.reason === "error" &&
          first.value.error.errorCode === "500" &&
          !signal?.aborted &&
          (await disableDraft())
        ) {
          signal?.throwIfAborted();
          return send(...args);
        }
        return {
          result: () => stream.result(),
          async *[Symbol.asyncIterator]() {
            if (!first.done) {
              yield first.value;
              yield* { [Symbol.asyncIterator]: () => iterator };
            }
          },
        };
      }
    }
    return send(...args);
  };
}

export function registerLlamaCppProvider(
  api: OpenClawPluginApi,
  mediaProvider: MediaUnderstandingProvider,
): void {
  api.registerProvider({
    ...llamaCppProviderDiscovery,
    auth: [
      {
        id: "local",
        label: LLAMA_CPP_PROVIDER_LABEL,
        hint: "Choose a Qwen, Gemma, or Muse model for this Gateway’s hardware and install llama.cpp",
        kind: "custom",
        wizard: {
          choiceId: LLAMA_CPP_PROVIDER_ID,
          choiceLabel: "Managed local server",
          choiceHint:
            "Choose a Qwen, Gemma, or Muse model for this Gateway’s hardware and install llama.cpp",
          groupId: LLAMA_CPP_PROVIDER_ID,
          groupLabel: "Local llama.cpp",
          groupHint: "Managed or external llama.cpp server",
          methodId: "local",
        },
        appGuidedSetup: {
          detect: async (ctx) => (await import("./setup.js")).detectLlamaCppSetup(ctx),
          prepare: async (ctx) => (await import("./setup.js")).prepareLlamaCppSetup(ctx),
        },
        run: async (ctx) => (await import("./setup.js")).runLlamaCppSetup(ctx),
        runNonInteractive: async (ctx) =>
          (await import("./setup.js")).configureLlamaCppNonInteractive(ctx),
      },
      createLlamaServerAuthMethod(LLAMA_CPP_SERVER),
      {
        id: "local-media",
        label: "Managed local OCR and vision",
        hint: "Recommend, install and verify local image models for this Gateway",
        kind: "custom",
        run: async (ctx) => {
          const { runLlamaCppMediaSetup } = await import("./media-setup.js");
          return await runLlamaCppMediaSetup(ctx, mediaProvider);
        },
      },
    ],
    normalizeResolvedModel: ({ config, model, phase }) => {
      const provider = config?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
      if (
        phase !== "configured" ||
        model.provider !== LLAMA_CPP_PROVIDER_ID ||
        !provider?.localService
      ) {
        return undefined;
      }
      let timedModel: typeof model | undefined;
      if (model.requestTimeoutMs === undefined && provider.timeoutSeconds === undefined) {
        const requestTimeoutMs = resolveTimeoutMs("plugin.llama-cpp.inference", 0, config);
        timedModel = requestTimeoutMs
          ? { ...model, requestTimeoutMs }
          : { ...model, firstEventTimeoutMs: model.firstEventTimeoutMs ?? 600_000 };
      }
      const source = model.params?.modelPath;
      if (
        model.parameterCount !== undefined ||
        model.api !== "openai-completions" ||
        model.baseUrl !== provider.baseUrl ||
        !resolveLlamaCppPresetPath(provider.localService) ||
        typeof source !== "string"
      ) {
        return timedModel;
      }
      // The default recipe pins its revision outside its public URI. Match the
      // same pin for size only, leaving the selected artifact and cache path alone.
      const selected = source.trim();
      const path = selected.includes("#") ? selected.replace(LLAMA_CPP_HF_PREFIX, "hf:") : selected;
      const recipe = findLlamaCppModelRecipe(
        path === `${DEFAULT_LLAMA_CPP_MODEL_URI}#${DEFAULT_LLAMA_CPP_MODEL_REVISION}`
          ? DEFAULT_LLAMA_CPP_MODEL_URI
          : path,
      );
      return recipe
        ? { ...(timedModel ?? model), parameterCount: recipe.parameterCount }
        : timedModel;
    },
    prepareDynamicModel: async (ctx) => {
      if (ctx.config?.models?.providers?.[LLAMA_CPP_PROVIDER_ID]?.localService) {
        return undefined;
      }
      const { prepareLlamaServerDynamicModel } = await import("./external-server/provider.js");
      return prepareLlamaServerDynamicModel(ctx);
    },
    reconcileLocalService: async (ctx) =>
      (await import("./managed-server.js")).reconcileManagedLlamaServer({
        ...ctx,
        config: api.config,
      }),
    classifyFailoverReason: ({ errorMessage }) =>
      isLlamaCppModelCacheError(errorMessage) ? "model_not_found" : undefined,
    formatUserFacingError: ({ errorMessage }) =>
      isLlamaCppModelCacheError(errorMessage) ? errorMessage : undefined,
    wrapSimpleCompletionStreamFn: wrapLlamaCppStream,
    resolveRequestOutputTokens: (_model, _options, transportLimit) => transportLimit,
    wrapStreamFn: wrapLlamaCppStream,
    ...buildProviderToolCompatFamilyHooks("llamacpp-gbnf"),
    wizard: {
      modelPicker: {
        label: "llama.cpp",
        hint: `Use a managed server or connect to ${LLAMA_SERVER_DEFAULT_ORIGIN}`,
        methodId: "local",
      },
    },
  });
}
