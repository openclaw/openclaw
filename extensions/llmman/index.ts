import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { LLMMAN_DEFAULT_BASE_URL, LLMMAN_PROVIDER_ID as PROVIDER_ID } from "./defaults.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "llmman Provider",
  description: "Bundled llmman provider plugin",
  manifest,
  provider: (api) => ({
    label: manifest.providerNames.llmman,
    docsPath: "/providers/llmman",
    manifestAuth: {
      promptMessage: "Enter llmman API key (llmman-local for a local server)",
      noteTitle: PROVIDER_ID,
      noteMessage: [
        "llmman serves local models over an OpenAI-compatible API.",
        `OpenClaw looks for it at ${LLMMAN_DEFAULT_BASE_URL}.`,
        "A loopback server needs no key: enter llmman-local.",
        "A server started with LLMMAN_API_KEYS needs one of those keys.",
      ].join("\n"),
    },
    extraAuth: [
      {
        id: "local",
        label: "llmman local server",
        hint: "Use a running llmman server",
        kind: "custom",
        wizard: {
          choiceId: "llmman-local",
          choiceLabel: "llmman local server",
          choiceHint: "Use a running llmman server",
          groupId: PROVIDER_ID,
          groupLabel: PROVIDER_ID,
          groupHint: "Local models, hosted providers, and hybrid routing",
          methodId: "local",
        },
        appGuidedSetup: {
          detectAvailability: async (ctx) =>
            (await import("./setup.js")).detectLlmmanAvailability(ctx),
          detect: async (ctx) =>
            (await import("./setup.js")).detectLlmman({
              ...ctx,
              modelConfig: api.runtime.modelConfig,
            }),
          prepare: async (ctx) =>
            (await import("./setup.js")).prepareLlmman({
              ...ctx,
              modelConfig: api.runtime.modelConfig,
            }),
        },
        run: async (ctx) =>
          (await import("./setup.js")).configureLlmmanLocal({
            ...ctx,
            modelConfig: api.runtime.modelConfig,
          }),
      },
    ],
    buildUnknownModelHint: () =>
      "Run `openclaw models list --refresh --provider llmman`, then try again. " +
      "If the model is not listed, check that llmman is running, accepts your key and has it pulled.",
    catalog: {
      order: "late",
      run: async (ctx) => {
        const { discoverOpenAICompatibleSelfHostedProvider } =
          await import("openclaw/plugin-sdk/provider-setup");
        const { LiveModelCatalogHttpError, runLiveProviderCatalog } =
          await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
        const { listLlmmanModels } = await import("./setup.js");
        const { apiKey, discoveryApiKey, profileId } = ctx.resolveProviderAuth(PROVIDER_ID);
        return await runLiveProviderCatalog({
          providerId: PROVIDER_ID,
          profileId,
          run: () =>
            discoverOpenAICompatibleSelfHostedProvider({
              ctx: { ...ctx, resolveProviderApiKey: () => ({ apiKey, discoveryApiKey }) },
              providerId: PROVIDER_ID,
              buildProvider: async (params) => {
                const result = await listLlmmanModels({
                  config: ctx.config,
                  baseUrl: params.baseUrl,
                  apiKey: params.apiKey,
                  env: ctx.env,
                  signal: ctx.signal,
                });
                if (result.kind === "http-error") {
                  throw new LiveModelCatalogHttpError(PROVIDER_ID, result.status);
                }
                if (result.kind !== "success") {
                  throw result.error;
                }
                return {
                  baseUrl: result.baseUrl,
                  api: "openai-completions" as const,
                  models: result.models,
                };
              },
            }),
        });
      },
    },
  }),
});
