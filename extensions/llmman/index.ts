import type {
  ProviderAuthContext,
  ProviderAuthMethod,
  ProviderCatalogContext,
  ProviderPrepareDynamicModelContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveMergedModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  createProviderApiKeyAuthMethod,
  defineSingleProviderPluginEntry,
} from "openclaw/plugin-sdk/provider-entry";
import { withAgentModelAliases } from "openclaw/plugin-sdk/provider-onboard";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "llmman";
const LLMMAN_DEFAULT_BASE_URL = "http://127.0.0.1:17434/v1";
const LLMMAN_API = "openai-completions" as const;
const MIN_CONTEXT_TOKENS = 16_384;
const CATALOG_REFRESH = { refreshFullCatalog: "wait", persistOfflineRefresh: true } as const;

export function formatLlmmanModelName(id: string): string {
  return id.replace(/^docker\.io\/(?:ai\/(?=.))?(?=.)/s, "").replace(/(?<=.):latest$/s, "");
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "llmman Provider",
  description: "Bundled llmman provider plugin",
  manifest,
  provider: (api) => ({
    label: manifest.providerNames.llmman,
    docsPath: "/providers/llmman",
    envVars: ["LLMMAN_API_KEY"],
    auth: [],
    extraAuth: [
      {
        ...buildApiKeyMethod({}),
        run: (ctx) => buildApiKeyMethod(ctx).run(ctx),
        runNonInteractive: async (ctx) =>
          (await buildApiKeyMethod(ctx).runNonInteractive?.(ctx)) ?? null,
      },
    ],
    ...(!resolveMergedModelProviderConfig(api.config, PROVIDER_ID) && {
      prepareDynamicModel: prepareListedModel,
      buildUnknownModelHint: () =>
        `Check that llmman runs at ${LLMMAN_DEFAULT_BASE_URL}, accepts LLMMAN_API_KEY if that is set, and lists this model: \`openclaw models list --refresh --provider llmman\`.`,
    }),
    catalog: {
      order: "late",
      run: async (ctx) => {
        const { runLiveProviderCatalog } =
          await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
        const auth = ctx.resolveProviderApiKey(PROVIDER_ID);
        return await runLiveProviderCatalog({
          providerId: PROVIDER_ID,
          profileId: auth.profileId,
          run: async () =>
            (await discoverLlmman({ ...ctx, resolveProviderApiKey: () => auth })).catalog,
        });
      },
    },
  }),
});

type SetupContext = Pick<ProviderAuthContext, "agentDir" | "credentialOnly" | "env">;

function buildApiKeyMethod(setup: SetupContext): ProviderAuthMethod {
  return createProviderApiKeyAuthMethod({
    providerId: PROVIDER_ID,
    methodId: "api-key",
    label: PROVIDER_ID,
    hint: "Local OpenAI-compatible model server",
    wizard: {
      choiceId: "llmman-api-key",
      choiceLabel: PROVIDER_ID,
      choiceHint: "Local OpenAI-compatible model server",
      groupId: PROVIDER_ID,
      groupLabel: PROVIDER_ID,
      groupHint: "Local models, hosted providers, and hybrid routing",
      methodId: "api-key",
    },
    optionKey: "llmmanApiKey",
    flagName: "--llmman-api-key",
    envVar: "LLMMAN_API_KEY",
    promptMessage: "Enter llmman API key (llmman-local for a local server)",
    noteTitle: PROVIDER_ID,
    noteMessage: [
      "llmman serves local models over an OpenAI-compatible API.",
      `OpenClaw looks for it at ${LLMMAN_DEFAULT_BASE_URL}.`,
      "A loopback server needs no key: enter llmman-local.",
      "A server started with LLMMAN_API_KEYS needs one of those keys.",
    ].join("\n"),
    preserveExistingPrimary: true,
    resolveDefaultModel: async (params) =>
      setup.credentialOnly ? undefined : await resolveStarterModel({ ...setup, ...params }),
    selectModel: async ({ config, signal }, apiKey) =>
      (await resolveStarterModel({ ...setup, config, signal, apiKey })) ?? {
        error: `llmman has no model that setup can use. Check that the server runs and accepts your key, and that it has a chat model with at least ${MIN_CONTEXT_TOKENS} tokens of context that your model policy allows. If your config has models.providers.llmman, declare the model there.`,
      },
  });
}

async function resolveStarterModel({
  config,
  agentDir,
  env = process.env,
  apiKey,
  signal,
}: Pick<ProviderAuthContext, "config" | "agentDir" | "env" | "signal"> & {
  apiKey: string;
}): Promise<string | undefined> {
  const entry = resolveMergedModelProviderConfig(config, PROVIDER_ID);
  const providers = entry && { [PROVIDER_ID]: entry };
  const listing =
    config.models?.mode === "replace"
      ? undefined
      : await discoverLlmman(
          singleKeyContext({
            config: { ...config, models: { ...config.models, providers } },
            env,
            signal,
            apiKey,
          }),
          entry?.timeoutSeconds && entry.timeoutSeconds * 1_000,
        ).catch(() => undefined);
  signal?.throwIfAborted();
  const listed = listing?.catalog?.provider;
  const candidates = new Map(
    listed?.models.map((model) => [
      model.id,
      { model, served: listing?.servedLimits.get(model.id), isMissing: false },
    ]),
  );
  for (const model of entry?.models ?? []) {
    const row = candidates.get(model.id);
    const isListingRoute =
      listed !== undefined &&
      (model.api ?? entry?.api ?? LLMMAN_API) === LLMMAN_API &&
      normalizeRouteUrl(model.baseUrl ?? listed.baseUrl) === normalizeRouteUrl(listed.baseUrl);
    candidates.set(model.id, {
      model: { ...row?.model, ...model },
      served: isListingRoute ? row?.served : undefined,
      isMissing: isListingRoute && !row,
    });
  }

  const { resolveAllowedModelRef } = await import("openclaw/plugin-sdk/agent-runtime");
  const { listAgentIds, resolveAgentDir, tryResolveDefaultAgentId } =
    await import("openclaw/plugin-sdk/agent-scope-runtime");
  const { selectPreferredLocalModelId } = await import("openclaw/plugin-sdk/provider-model-shared");
  const agentId =
    listAgentIds(config).find((id) => resolveAgentDir(config, id, env) === agentDir) ??
    tryResolveDefaultAgentId(config);
  const defaults = config.agents?.defaults;
  const isAllowed = (raw: string) => {
    const aliases = withAgentModelAliases(defaults?.models, [raw]);
    const agents = { ...config.agents, defaults: { ...defaults, models: aliases } };
    const cfg = { ...config, agents };
    return !(
      "error" in
      resolveAllowedModelRef({ cfg, agentId, raw, catalog: [], defaultProvider: PROVIDER_ID })
    );
  };
  const eligible = [...candidates.values()].filter(
    ({ model: { id, inference, contextTokens, contextWindow }, served }) =>
      inference?.chat !== false &&
      inference?.chatEvidence !== "unlikely" &&
      Math.min(contextTokens ?? Infinity, contextWindow ?? Infinity, served ?? Infinity) >=
        MIN_CONTEXT_TOKENS &&
      isAllowed(`${PROVIDER_ID}/${id}`),
  );
  const prefer = (from: typeof eligible) =>
    selectPreferredLocalModelId(from.map(({ model }) => model.id));
  const starter = prefer(eligible.filter(({ isMissing }) => !isMissing)) ?? prefer(eligible);
  return starter && `${PROVIDER_ID}/${starter}`;
}

function singleKeyContext({
  apiKey,
  env = process.env,
  ...context
}: Pick<ProviderCatalogContext, "config" | "signal"> & {
  apiKey: string | undefined;
  env?: NodeJS.ProcessEnv;
}): ProviderCatalogContext {
  return {
    ...context,
    env,
    resolveProviderApiKey: () => ({ apiKey, discoveryApiKey: apiKey }),
    resolveProviderAuth: () => ({ apiKey, mode: "api_key", source: "profile" }),
  };
}

function normalizeRouteUrl(value: string): string {
  const url = URL.parse(value.trim());
  if (!url) {
    return value;
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.href;
}

async function prepareListedModel({
  config,
  agentDir,
  workspaceDir,
  modelId,
  authProfileId,
}: ProviderPrepareDynamicModelContext): Promise<ProviderRuntimeModel | undefined> {
  if (config?.models?.mode === "replace" || resolveMergedModelProviderConfig(config, PROVIDER_ID)) {
    return undefined;
  }
  const { ensureAuthProfileStoreAsync, findModelInCatalog, loadPreparedModelCatalog } =
    await import("openclaw/plugin-sdk/agent-runtime");
  const scope = {
    config,
    agentDir,
    workspaceDir,
    providerDiscoveryProviderIds: [PROVIDER_ID],
  };
  const find = async (options: Parameters<typeof loadPreparedModelCatalog>[0]) =>
    findModelInCatalog(
      await loadPreparedModelCatalog({ ...scope, ...options }),
      PROVIDER_ID,
      modelId,
    );
  const refresh = async () => {
    if (!authProfileId) {
      return await find(CATALOG_REFRESH);
    }
    const { resolveApiKeyForProvider } = await import("openclaw/plugin-sdk/provider-auth-runtime");
    const { apiKey } = await resolveApiKeyForProvider({
      provider: PROVIDER_ID,
      cfg: config,
      agentDir,
      workspaceDir,
      profileId: authProfileId,
      lockedProfile: true,
    });
    const listUnsaved = async () => {
      const listing = await discoverLlmman(singleKeyContext({ config: config ?? {}, apiKey }));
      return listing.catalog?.provider.models.find((model) => model.id === modelId);
    };
    const { profiles } = await ensureAuthProfileStoreAsync(agentDir);
    if (profiles[authProfileId]?.setup) {
      return await listUnsaved();
    }
    const env = process.env.LLMMAN_API_KEY && { ...process.env, LLMMAN_API_KEY: apiKey };
    return await find({ ...CATALOG_REFRESH, ...(env && { env }) }).catch(listUnsaved);
  };
  const entry =
    (await find({ readOnly: true }).catch(() => undefined)) ??
    (await refresh().catch(() => undefined));
  if (!entry) {
    return undefined;
  }
  const { buildOpenAICompatibleLiveModels } =
    await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
  const connection = { baseUrl: entry.baseUrl ?? LLMMAN_DEFAULT_BASE_URL, api: LLMMAN_API };
  const [base] = buildOpenAICompatibleLiveModels([{ id: modelId }], { ...connection, models: [] });
  return (
    base && {
      ...entry,
      ...connection,
      provider: PROVIDER_ID,
      cost: base.cost,
      maxTokens: base.maxTokens,
      reasoning: entry.reasoning ?? base.reasoning,
      input: (entry.input ?? base.input).filter((kind) => kind === "text" || kind === "image"),
    }
  );
}

async function discoverLlmman(ctx: ProviderCatalogContext, timeoutMs?: number) {
  const { discoverOpenAICompatibleLocalModels, discoverOpenAICompatibleSelfHostedProvider } =
    await import("openclaw/plugin-sdk/provider-setup");
  const {
    buildOpenAICompatibleLiveModels,
    LiveModelCatalogHttpError,
    readLiveModelCatalogPositiveSafeIntegerField: readLimit,
    readLiveModelContextWindow,
  } = await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
  const servedLimits = new Map<string, number | undefined>();
  const catalog = await discoverOpenAICompatibleSelfHostedProvider({
    ctx,
    providerId: PROVIDER_ID,
    buildProvider: async (params) => {
      const baseUrl = (params.baseUrl?.trim() || LLMMAN_DEFAULT_BASE_URL).replace(/\/+$/, "");
      const result = await discoverOpenAICompatibleLocalModels({
        baseUrl,
        apiKey: params.apiKey,
        configuredProvider: { config: ctx.config, id: PROVIDER_ID },
        env: ctx.env,
        signal: ctx.signal,
        timeoutMs,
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
            servedLimits.set(row.id, row.servingTokens);
            const trained = readLimit(row.model.meta, "n_ctx_train");
            if (trained !== undefined && readLiveModelContextWindow(row.model) === undefined) {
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
        { baseUrl, api: LLMMAN_API, models: [] },
      );
      const hasOwnEntry = resolveMergedModelProviderConfig(ctx.config, PROVIDER_ID) !== undefined;
      for (const model of models) {
        const served = servedLimits.get(model.id);
        if (served !== undefined && !hasOwnEntry) {
          model.contextTokens = served;
        }
        if (model.name === model.id) {
          model.name = formatLlmmanModelName(model.id);
        }
      }
      return { baseUrl, api: LLMMAN_API, models };
    },
  });
  return { catalog, servedLimits };
}
