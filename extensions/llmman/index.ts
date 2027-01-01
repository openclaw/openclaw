import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "llmman";
const LLMMAN_DEFAULT_BASE_URL = "http://127.0.0.1:17434/v1";

export function formatLlmmanModelName(id: string): string {
  return id.replace(/^docker\.io\/(?:ai\/(?=.))?(?=.)/s, "").replace(/(?<=.):latest$/s, "");
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "llmman Provider",
  description: "Bundled llmman provider plugin",
  manifest,
  provider: {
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
    catalog: {
      order: "late",
      run: async (ctx) => {
        const { discoverOpenAICompatibleLocalModels, discoverOpenAICompatibleSelfHostedProvider } =
          await import("openclaw/plugin-sdk/provider-setup");
        const {
          buildOpenAICompatibleLiveModels,
          LiveModelCatalogHttpError,
          readLiveModelCatalogPositiveSafeIntegerField: readLimit,
          readLiveModelContextWindow,
          runLiveProviderCatalog,
        } = await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
        const auth = ctx.resolveProviderApiKey(PROVIDER_ID);
        return await runLiveProviderCatalog({
          providerId: PROVIDER_ID,
          profileId: auth.profileId,
          run: () =>
            discoverOpenAICompatibleSelfHostedProvider({
              ctx: { ...ctx, resolveProviderApiKey: () => auth },
              providerId: PROVIDER_ID,
              buildProvider: async (params) => {
                const baseUrl = (params.baseUrl?.trim() || LLMMAN_DEFAULT_BASE_URL).replace(
                  /\/+$/,
                  "",
                );
                const result = await discoverOpenAICompatibleLocalModels({
                  baseUrl,
                  apiKey: params.apiKey,
                  configuredProvider: { config: ctx.config, id: PROVIDER_ID },
                  env: ctx.env,
                  signal: ctx.signal,
                  label: PROVIDER_ID,
                  discoverRuntimeContext: false,
                  rawResult: true,
                  captureServingLimits: true,
                  onDiscoveryResult(listing) {
                    if (listing.kind !== "success") {
                      return;
                    }
                    for (const row of listing.catalogRows) {
                      for (const model of row.peers ?? [row.model]) {
                        const served =
                          readLimit(model, "max_model_len") ??
                          readLimit(model.meta, "n_ctx") ??
                          readLimit(model, "context_length");
                        if (served !== undefined) {
                          row.servingTokens = Math.min(row.servingTokens ?? served, served);
                        }
                      }
                      const trained = readLimit(row.model.meta, "n_ctx_train");
                      if (
                        trained !== undefined &&
                        readLiveModelContextWindow(row.model) === undefined
                      ) {
                        row.model = { ...row.model, context_window: trained };
                      }
                    }
                  },
                });
                if (result.kind === "http-error") {
                  throw new LiveModelCatalogHttpError(PROVIDER_ID, result.status);
                }
                if (result.kind !== "success") {
                  throw result.error;
                }
                const models = buildOpenAICompatibleLiveModels(
                  result.catalogRows.map(({ model }) => model),
                  { baseUrl, api: "openai-completions", models: [] },
                );
                for (const model of models) {
                  const shortId = formatLlmmanModelName(model.id);
                  if (shortId !== model.id) {
                    model.params = { ...model.params, nativeModelAliases: [shortId] };
                    model.name = model.name === model.id ? shortId : model.name;
                  }
                }
                return { baseUrl, api: "openai-completions" as const, models };
              },
            }),
        });
      },
    },
  },
});
