import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "../../packages/normalization-core/src/string-normalization.js";
import type { DecisionProviderV2 } from "../decisions/provider-types.js";
import {
  isPluginManifestOnboardingScope,
  normalizeProviderAssistantVisibility,
} from "../plugins/manifest-capability-normalizers.js";
import type {
  PluginManifestProviderAuthChoice,
  PluginManifestSetupProvider,
} from "../plugins/manifest-types.js";
import { createProviderApiKeyAuthMethod } from "../plugins/provider-api-key-auth.js";
import {
  applyProviderManifestModelDefaults,
  buildManifestModelProviderConfig,
  buildSingleProviderApiKeyCatalog,
  readManifestProviderDefaultModelRef,
} from "../plugins/provider-catalog.js";
import type {
  ProviderPlugin,
  ProviderCatalogContext,
  ProviderCatalogResult,
  ProviderAuthMethod,
  ProviderPluginCatalog,
  ProviderPluginWizardSetup,
} from "../plugins/types.js";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "./lazy-runtime.js";
import { definePluginEntry } from "./plugin-entry.js";
import type {
  OpenClawPluginApi,
  OpenClawPluginConfigSchema,
  OpenClawPluginDefinition,
} from "./plugin-entry.js";
import type { OpenAICompatibleModelDiscoveryOptions } from "./provider-catalog-live-runtime.js";

const liveCatalogRuntime = createLazyRuntimeModule(
  () => import("./provider-catalog-live-runtime.js"),
);
const buildOpenAICompatibleProviderCatalog = createLazyRuntimeMethod(
  liveCatalogRuntime,
  (runtime) => runtime.buildOpenAICompatibleProviderCatalog,
);
const runLiveProviderCatalog = createLazyRuntimeMethod(
  liveCatalogRuntime,
  (runtime) => runtime.runLiveProviderCatalog,
);

export { createProviderApiKeyAuthMethod };

type ApiKeyAuthMethodOptions = Parameters<typeof createProviderApiKeyAuthMethod>[0];

type SingleProviderPluginManifestAuthChoice = Pick<
  PluginManifestProviderAuthChoice,
  | "provider"
  | "method"
  | "choiceId"
  | "choiceLabel"
  | "choiceHint"
  | "groupId"
  | "groupLabel"
  | "groupHint"
  | "optionKey"
  | "cliFlag"
  | "assistantPriority"
  | "onboardingFeatured"
> & {
  modelTarget?: string;
  assistantVisibility?: string;
  onboardingScopes?: readonly string[];
};

type SingleProviderPluginManifest = {
  setup?: {
    providers?: readonly Pick<PluginManifestSetupProvider, "id" | "envVars">[];
  };
  providerAuthChoices?: readonly SingleProviderPluginManifestAuthChoice[];
  modelCatalog?: {
    providers?: Readonly<Record<string, unknown>>;
    discovery?: Readonly<Record<string, unknown>>;
  };
};

export type SingleProviderPluginApiKeyAuthOptions = Omit<
  ApiKeyAuthMethodOptions,
  "providerId" | "expectedProviders" | "wizard"
> & {
  expectedProviders?: string[];
  wizard?: false | ProviderPluginWizardSetup;
};

type ManifestProviderAuthOptions = Omit<
  SingleProviderPluginApiKeyAuthOptions,
  "methodId" | "label" | "optionKey" | "flagName" | "envVar" | "promptMessage"
> & {
  promptMessage?: string;
};

type SingleProviderPluginCatalogOptions =
  | {
      buildProvider?: Parameters<typeof buildSingleProviderApiKeyCatalog>[0]["buildProvider"];
      buildStaticProvider?: Parameters<typeof buildSingleProviderApiKeyCatalog>[0]["buildProvider"];
      allowExplicitBaseUrl?: boolean;
      liveModelDiscovery?: true | OpenAICompatibleModelDiscoveryOptions;
      discoveryMode?: "strict";
      run?: never;
      order?: never;
      staticRun?: never;
    }
  | {
      run: ProviderPluginCatalog["run"];
      staticRun?: ProviderPluginCatalog["run"];
      order?: ProviderPluginCatalog["order"];
      buildProvider?: never;
      buildStaticProvider?: never;
      allowExplicitBaseUrl?: never;
      liveModelDiscovery?: never;
      discoveryMode?: never;
    };

type SingleProviderPluginDefinition = {
  id?: string;
  label: string;
  docsPath: string;
  aliases?: string[];
  envVars?: string[];
  auth?: SingleProviderPluginApiKeyAuthOptions[];
  manifestAuth?: ManifestProviderAuthOptions;
  extraAuth?: ProviderAuthMethod[];
  catalog: SingleProviderPluginCatalogOptions;
} & Omit<
  ProviderPlugin,
  "id" | "label" | "docsPath" | "aliases" | "envVars" | "auth" | "catalog" | "staticCatalog"
>;

export type SingleProviderPluginOptions = {
  id: string;
  name: string;
  description: string;
  manifest?: SingleProviderPluginManifest;
  /**
   * @deprecated Declare exclusive plugin kind in `openclaw.plugin.json` via
   * manifest `kind`. Runtime-entry `kind` remains only as a compatibility
   * fallback for older plugins.
   */
  kind?: OpenClawPluginDefinition["kind"];
  configSchema?: OpenClawPluginConfigSchema | (() => OpenClawPluginConfigSchema);
  provider?:
    | SingleProviderPluginDefinition
    | ((api: OpenClawPluginApi) => SingleProviderPluginDefinition);
  register?: (api: OpenClawPluginApi) => void;
};

function resolveManifestProviderAuth(params: {
  manifest: SingleProviderPluginManifest | undefined;
  providerId: string;
  providerLabel: string;
  overrides?: ManifestProviderAuthOptions;
}): SingleProviderPluginApiKeyAuthOptions[] {
  const choice = params.manifest?.providerAuthChoices?.find(
    (entry) => entry.provider === params.providerId && entry.method === "api-key",
  );
  if (!choice) {
    return [];
  }
  const envVar = params.manifest?.setup?.providers?.find((entry) => entry.id === params.providerId)
    ?.envVars?.[0];
  if (!choice.choiceLabel || !choice.optionKey || !choice.cliFlag?.startsWith("--") || !envVar) {
    throw new Error(`Incomplete manifest API-key auth for provider "${params.providerId}"`);
  }
  const defaultModel = readManifestProviderDefaultModelRef(params.manifest, params.providerId);
  const assistantVisibility = normalizeProviderAssistantVisibility(choice.assistantVisibility);
  const onboardingScopes = choice.onboardingScopes?.filter(isPluginManifestOnboardingScope);
  return [
    {
      methodId: choice.method,
      label: choice.choiceLabel,
      ...(choice.choiceHint || choice.groupHint
        ? { hint: choice.choiceHint ?? choice.groupHint }
        : {}),
      optionKey: choice.optionKey,
      flagName: choice.cliFlag as `--${string}`,
      envVar,
      promptMessage: `Enter ${choice.choiceLabel}`,
      ...(defaultModel ? { defaultModel } : {}),
      ...params.overrides,
      wizard:
        params.overrides?.wizard === false
          ? false
          : {
              choiceId: choice.choiceId,
              choiceLabel: choice.choiceLabel,
              groupId: choice.groupId ?? params.providerId,
              groupLabel: choice.groupLabel ?? params.providerLabel,
              ...(choice.choiceHint ? { choiceHint: choice.choiceHint } : {}),
              ...(choice.groupHint ? { groupHint: choice.groupHint } : {}),
              ...(choice.assistantPriority !== undefined
                ? { assistantPriority: choice.assistantPriority }
                : {}),
              ...(assistantVisibility ? { assistantVisibility } : {}),
              ...(choice.modelTarget === "utility" ? { modelTarget: "utility" as const } : {}),
              ...(choice.onboardingFeatured !== undefined
                ? { onboardingFeatured: choice.onboardingFeatured }
                : {}),
              ...(onboardingScopes?.length ? { onboardingScopes } : {}),
              methodId: choice.method,
              ...params.overrides?.wizard,
            },
    },
  ];
}

function resolveWizardSetup(params: {
  providerId: string;
  providerLabel: string;
  auth: SingleProviderPluginApiKeyAuthOptions;
}): ProviderPluginWizardSetup | undefined {
  if (params.auth.wizard === false) {
    return undefined;
  }
  const wizard = params.auth.wizard ?? {};
  const methodId = params.auth.methodId.trim();
  return {
    choiceId: wizard.choiceId ?? `${params.providerId}-${methodId}`,
    ...(wizard.modelTarget ? { modelTarget: wizard.modelTarget } : {}),
    choiceLabel: wizard.choiceLabel ?? params.auth.label,
    ...(wizard.choiceHint ? { choiceHint: wizard.choiceHint } : {}),
    ...(wizard.assistantPriority !== undefined
      ? { assistantPriority: wizard.assistantPriority }
      : {}),
    ...(wizard.assistantVisibility ? { assistantVisibility: wizard.assistantVisibility } : {}),
    ...(wizard.onboardingFeatured !== undefined
      ? { onboardingFeatured: wizard.onboardingFeatured }
      : {}),
    groupId: wizard.groupId ?? params.providerId,
    groupLabel: wizard.groupLabel ?? params.providerLabel,
    ...((wizard.groupHint ?? params.auth.hint)
      ? { groupHint: wizard.groupHint ?? params.auth.hint }
      : {}),
    methodId,
    ...(wizard.onboardingScopes ? { onboardingScopes: wizard.onboardingScopes } : {}),
    ...(wizard.modelAllowlist ? { modelAllowlist: wizard.modelAllowlist } : {}),
    ...(wizard.modelSelection ? { modelSelection: wizard.modelSelection } : {}),
  };
}

function resolveEnvVars(params: {
  envVars?: string[];
  auth?: SingleProviderPluginApiKeyAuthOptions[];
}): string[] | undefined {
  const combined = normalizeStringEntries([
    ...(params.envVars ?? []),
    ...(params.auth ?? []).map((entry) => entry.envVar),
  ]);
  return combined.length > 0 ? uniqueStrings(combined) : undefined;
}

export function defineSingleProviderPluginEntry(options: SingleProviderPluginOptions) {
  return definePluginEntry({
    id: options.id,
    name: options.name,
    description: options.description,
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.configSchema ? { configSchema: options.configSchema } : {}),
    register(api) {
      const provider =
        typeof options.provider === "function" ? options.provider(api) : options.provider;
      if (provider) {
        const providerId = provider.id ?? options.id;
        if (
          !("run" in provider.catalog) &&
          !provider.catalog.buildProvider &&
          !options.manifest?.modelCatalog?.providers?.[providerId]
        ) {
          throw new Error(`Missing modelCatalog.providers.${providerId}`);
        }
        const providerAuth =
          provider.auth ??
          resolveManifestProviderAuth({
            manifest: options.manifest,
            providerId,
            providerLabel: provider.label,
            overrides: provider.manifestAuth,
          });
        const auth = providerAuth.map((entry) => {
          const { wizard: _wizard, ...authParams } = entry;
          const wizard = resolveWizardSetup({
            providerId,
            providerLabel: provider.label,
            auth: entry,
          });
          return createProviderApiKeyAuthMethod({
            ...authParams,
            providerId,
            expectedProviders: entry.expectedProviders ?? [providerId],
            ...(wizard ? { wizard } : {}),
          });
        });
        const envVars = resolveEnvVars({
          envVars: provider.envVars,
          auth: providerAuth,
        });
        auth.push(...(provider.extraAuth ?? []));
        const buildManifestProvider = () =>
          buildManifestModelProviderConfig({
            providerId,
            catalog: options.manifest?.modelCatalog?.providers?.[providerId],
          });
        let catalog: ProviderPluginCatalog;
        if ("run" in provider.catalog) {
          const catalogRun = provider.catalog.run;
          catalog = {
            order: provider.catalog.order ?? "simple",
            run: catalogRun!,
          };
        } else {
          const catalogProviderIds = new Set(
            [providerId, ...(provider.aliases ?? []), ...(provider.hookAliases ?? [])].map(
              normalizeProviderId,
            ),
          );
          const buildProvider = provider.catalog.buildProvider ?? buildManifestProvider;
          const { liveModelDiscovery } = provider.catalog;
          const modelDiscovery = liveModelDiscovery === true ? undefined : liveModelDiscovery;
          const usesManifestDefaults =
            buildProvider === buildManifestProvider && !modelDiscovery?.projectRows;
          catalog = {
            order: "simple",
            run: async (ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> => {
              if (
                ctx.providerIds !== undefined &&
                !ctx.providerIds.some((id) => catalogProviderIds.has(id))
              ) {
                return null;
              }
              const defaults = usesManifestDefaults ? ctx.manifestModelDefaults : undefined;
              if (liveModelDiscovery) {
                return buildOpenAICompatibleProviderCatalog({
                  ctx,
                  providerId,
                  providerAliases: [...(provider.aliases ?? []), ...(provider.hookAliases ?? [])],
                  buildProvider,
                  discoveryMode: provider.catalog.discoveryMode,
                  ...(defaults ? { manifestModelDefaults: defaults } : {}),
                  ...(provider.catalog.allowExplicitBaseUrl ? { allowExplicitBaseUrl: true } : {}),
                  ...(modelDiscovery ? { modelDiscovery } : {}),
                });
              }
              const run = () =>
                buildSingleProviderApiKeyCatalog({
                  ctx,
                  providerId,
                  buildProvider,
                  ...(provider.catalog.allowExplicitBaseUrl ? { allowExplicitBaseUrl: true } : {}),
                });
              const result = await (provider.catalog.discoveryMode === "strict"
                ? runLiveProviderCatalog({ providerId, run })
                : run());
              return defaults && result && "provider" in result
                ? {
                    ...result,
                    provider: applyProviderManifestModelDefaults(result.provider, defaults),
                  }
                : result;
            },
          };
        }
        const manifestStaticProvider =
          "run" in provider.catalog
            ? undefined
            : (provider.catalog.buildStaticProvider ??
              (provider.catalog.buildProvider ? undefined : buildManifestProvider));
        const staticCatalog: ProviderPluginCatalog | undefined =
          "run" in provider.catalog
            ? provider.catalog.staticRun
              ? {
                  order: provider.catalog.order ?? "simple",
                  run: provider.catalog.staticRun,
                }
              : undefined
            : manifestStaticProvider
              ? {
                  order: "simple",
                  run: async (ctx) => {
                    const defaults =
                      manifestStaticProvider === buildManifestProvider
                        ? ctx.manifestModelDefaults
                        : undefined;
                    return {
                      provider: applyProviderManifestModelDefaults(
                        await manifestStaticProvider(),
                        defaults,
                      ),
                    };
                  },
                }
              : undefined;
        api.registerProvider({
          id: providerId,
          label: provider.label,
          docsPath: provider.docsPath,
          ...(provider.aliases ? { aliases: provider.aliases } : {}),
          ...(envVars ? { envVars } : {}),
          auth,
          catalog,
          ...(staticCatalog ? { staticCatalog } : {}),
          ...Object.fromEntries(
            Object.entries(provider).filter(
              ([key]) =>
                ![
                  "id",
                  "label",
                  "docsPath",
                  "aliases",
                  "envVars",
                  "auth",
                  "manifestAuth",
                  "extraAuth",
                  "catalog",
                  "staticCatalog",
                ].includes(key),
            ),
          ),
        });
      }
      options.register?.(api);
    },
  });
}

type LazyDecisionEvaluator = (
  batch: Parameters<DecisionProviderV2["evaluate"]>[0],
  context: Parameters<DecisionProviderV2["evaluate"]>[1],
) => ReturnType<DecisionProviderV2["evaluate"]>;

/** Build a contract-v2 decision provider whose runtime module loads lazily on first evaluation. */
export function createLazyDecisionProvider<TModule>(params: {
  id: string;
  loadRuntime: () => Promise<TModule>;
  pickEvaluate: (runtime: TModule) => LazyDecisionEvaluator;
}): DecisionProviderV2 {
  const load = createLazyRuntimeModule(params.loadRuntime);
  return {
    id: params.id,
    contractVersion: 2,
    async evaluate(batch, context) {
      context.signal.throwIfAborted();
      const runtime = await load();
      context.signal.throwIfAborted();
      return params.pickEvaluate(runtime)(batch, context);
    },
  };
}

const openAICompatibleDecisionRuntime = createLazyRuntimeModule(
  () => import("./decisions-openai-runtime.js"),
);

/** Define a cold-registering plugin entry for an OpenAI-compatible native Decisions API provider. */
export function defineOpenAICompatibleDecisionPluginEntry(options: {
  id: string;
  name: string;
  description: string;
  label: string;
  docsPath: string;
  envVar: string;
  optionKey: string;
  flagName: `--${string}`;
  modelId: string;
  defaultBaseUrl: string;
  maxScoreCriteriaLength: number;
}): OpenClawPluginDefinition & { register: (api: OpenClawPluginApi) => void } {
  return definePluginEntry({
    id: options.id,
    name: options.name,
    description: options.description,
    register(api) {
      api.registerProvider({
        id: options.id,
        label: options.label,
        docsPath: options.docsPath,
        envVars: [options.envVar],
        // Connecting credentials never changes either model selection.
        auth: [
          createProviderApiKeyAuthMethod({
            providerId: options.id,
            methodId: "api-key",
            label: `${options.label} API key`,
            optionKey: options.optionKey,
            flagName: options.flagName,
            envVar: options.envVar,
            promptMessage: `Enter your ${options.label} API key`,
          }),
        ],
      });
      api.registerDecisionProvider({
        id: options.id,
        contractVersion: 2,
        async evaluate(batch, context) {
          context.signal.throwIfAborted();
          if (
            context.model.provider !== options.id ||
            context.model.id !== options.modelId ||
            context.model.api !== undefined ||
            (batch.state.type !== "text" && batch.state.type !== "json") ||
            Object.values(batch.questions).some(
              (question) =>
                question.type === "score" &&
                question.criteria.length > options.maxScoreCriteriaLength,
            )
          ) {
            return { status: "unavailable", reason: "unsupported-input" };
          }
          const { evaluateOpenAICompatibleDecision } = await openAICompatibleDecisionRuntime();
          context.signal.throwIfAborted();
          return evaluateOpenAICompatibleDecision(batch, context, {
            provider: options.id,
            baseUrl: context.model.baseUrl ?? options.defaultBaseUrl,
          });
        },
      });
    },
  });
}
