import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { copyModelOutputLimit, modelOutputLimitSource } from "../../config/model-provider-rows.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../../config/runtime-source-projection.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import type { OAuthProviderInterface } from "../../llm/utils/oauth/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  captureProfileDefaultBindings,
  captureProfileDefaultSources,
  restoreProfileDefaultBindings,
} from "../../plugins/provider-manifest-defaults.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { normalizeOptionalSecretInput } from "../../utils/normalize-secret-input.js";
import { sanitizeModelHeaders } from "../embedded-agent-runner/model.inline-provider.js";
import { hasUsableCustomProviderApiKey } from "../model-auth-provider-config.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "../model-auth-runtime-config.js";
import {
  cloneModelCatalogSource,
  parseModelCatalogJson,
  restorePluginModelSources,
  type PlannedModelCatalogSources,
} from "../model-catalog-json.js";
import { modelTransportRoutesPhysicallyMatch } from "../model-compat-catalog.js";
import { resolveModelPluginMetadataSnapshot } from "../model-discovery-context.js";
import {
  buildSourceModelFields,
  mergeProviderModels,
  normalizeProviderMapKeys,
  validateProviderModels,
} from "../models-config.merge.js";
import { materializeConfiguredProviderCatalogModels } from "../models-config.providers.catalog.js";
import { legacyPluginModelCatalogWarning } from "../plugin-model-catalog-legacy-source.js";
import { repairPluginModelCatalogDocument } from "../plugin-model-catalog-repair.js";
import {
  isGeneratedPluginModelCatalog,
  loadPersistedPluginModelCatalogsReadOnly,
  type PersistedPluginModelCatalog,
  type PluginModelCatalogMetadataSnapshot,
} from "../plugin-model-catalog.js";
import { resolveProviderDisplayName } from "../provider-display-name.js";
import { getAuthStorageOAuthProviderRegistry } from "./auth-storage-oauth-registry.js";
import type { AuthStatus, AuthStorage } from "./auth-storage.core.js";
import {
  scopeModelProviderRequestConfig,
  resolveModelRegistryRequestAuth,
  hasModelRegistryConfiguredAuth,
  resolveModelRegistryProviderApiKey,
} from "./model-registry-request-auth.js";
import {
  createRegistryRuntimeModel,
  parseRegistryRuntimeModels,
} from "./model-registry-runtime-model.js";
import {
  getModelRegistryRuntime,
  initializeModelRegistryRuntime,
  resetModelRegistryRuntime,
} from "./model-registry-runtime.js";
import {
  formatValidationPath,
  omitInvalidModelCosts,
  validateModelsConfig,
} from "./model-registry-schema.js";
import {
  captureProviderSource,
  cloneMapValues,
  emptyCustomModelsResult,
  mergeProviderSources,
  projectProviderRequestConfig,
  storeModelHeaders,
  type ProviderRequestConfig,
  type CustomModelsResult,
  readGeneratedPluginModelCatalogProviders,
  readModelRegistrySources,
  type PreparedModelRegistrySources,
  type RegistryProviderSources,
  type ResolvedRequestAuth,
} from "./model-registry-sources.js";
import type { ProviderConfigInput } from "./provider-config.js";

export type { ProviderConfigInput } from "./provider-config.js";
export type { ResolvedRequestAuth } from "./model-registry-sources.js";

const log = createSubsystemLogger("agents/model-registry");

function cloneRegistryModels(models: Model[]): Model[] {
  const targets = models.map((model) => model.compat);
  const sources = captureProfileDefaultSources(targets);
  let clones: Model[];
  if (sources.length === 0) {
    clones = structuredClone(models);
  } else {
    const cloned = structuredClone({
      models,
      bindings: captureProfileDefaultBindings(targets, sources),
    });
    restoreProfileDefaultBindings(sources, cloned.bindings);
    clones = cloned.models;
  }
  clones.forEach((model, index) => {
    const source = models[index];
    if (source) {
      copyModelOutputLimit(source, model);
    }
  });
  return clones;
}

type ModelRegistryOptions = {
  config?: OpenClawConfig;
  includePluginCatalogs?: boolean;
  modelsJsonContents?: string | null;
  plannedCatalogs?: PlannedModelCatalogSources;
  pluginCatalogs?: readonly PersistedPluginModelCatalog[];
  excludeGeneratedProviderIds?: readonly string[];
  staticProviderConfigs?: Readonly<Record<string, ModelProviderConfig>>;
  pluginMetadataSnapshot?: PluginModelCatalogMetadataSnapshot;
  sourceSnapshot?: ModelRegistry;
  selectedModel?: { provider: string; modelId: string };
  workspaceDir?: string;
};

type ModelRegistryCatalogSnapshot = {
  models: Model[];
  providerRequestConfigs: Map<string, ProviderRequestConfig>;
  modelRequestHeaders: Map<string, Record<string, string>>;
  loadError: string | undefined;
  pluginMetadataSnapshot: PluginModelCatalogMetadataSnapshot | undefined;
  oauthProviders: OAuthProviderInterface[];
};

export class ModelRegistry {
  private models: Model[] = [];
  private config: OpenClawConfig | undefined;
  private providerRequestConfigs: Map<string, ProviderRequestConfig> = new Map();
  private modelRequestHeaders: Map<string, Record<string, string>> = new Map();
  private registeredProviders: Map<string, ProviderConfigInput> = new Map();
  private loadError: string | undefined = undefined;
  readonly authStorage: AuthStorage;
  private modelsJsonPath: string | undefined;
  private modelsJsonContents: string | null | undefined;
  private readonly pluginCatalogs: readonly PersistedPluginModelCatalog[] | undefined;
  private readonly excludeGeneratedProviderIds: ReadonlySet<string>;
  private staticProviderConfigs: Readonly<Record<string, ModelProviderConfig>> | undefined;
  private pluginMetadataSnapshot: PluginModelCatalogMetadataSnapshot | undefined;
  private baseCatalogSnapshot: ModelRegistryCatalogSnapshot | undefined;
  private sourceSnapshot: ModelRegistryCatalogSnapshot | undefined;
  private modelScope?: {
    source: Model[];
    index: number;
  };

  private constructor(
    authStorage: AuthStorage,
    modelsJsonPath: string | undefined,
    options: ModelRegistryOptions = {},
    publishedModels?: ReadonlyMap<string, readonly Model[]>,
    prepared?: PreparedModelRegistrySources,
  ) {
    this.authStorage = authStorage;
    this.config = options.config ?? options.sourceSnapshot?.config;
    this.excludeGeneratedProviderIds = new Set(options.excludeGeneratedProviderIds);
    this.pluginCatalogs = options.includePluginCatalogs === false ? [] : options.pluginCatalogs;
    initializeModelRegistryRuntime(this);
    if (options.sourceSnapshot) {
      const source = options.sourceSnapshot;
      const captured = source.baseCatalogSnapshot ?? source.captureCatalogSnapshot();
      const sourceSnapshot = publishedModels
        ? {
            ...captured,
            models: [
              ...captured.models.filter((model) => !publishedModels.has(model.provider)),
              ...[...publishedModels.values()].flat(),
            ],
          }
        : captured;
      this.sourceSnapshot = sourceSnapshot;
      this.baseCatalogSnapshot = sourceSnapshot;
      this.restoreSourceCatalog(sourceSnapshot, options.selectedModel);
      this.registeredProviders = cloneMapValues(source.registeredProviders);
      getAuthStorageOAuthProviderRegistry(authStorage).reset();
      for (const oauthProvider of sourceSnapshot.oauthProviders) {
        getAuthStorageOAuthProviderRegistry(authStorage).register(oauthProvider);
      }
      for (const [providerName, config] of this.registeredProviders.entries()) {
        this.applyProviderConfig(providerName, config);
      }
      return;
    }
    this.modelsJsonPath = modelsJsonPath;
    this.modelsJsonContents = options.modelsJsonContents;
    this.staticProviderConfigs = options.staticProviderConfigs;
    this.pluginMetadataSnapshot = resolveModelPluginMetadataSnapshot({
      config: this.config,
      ...(options.pluginMetadataSnapshot
        ? { pluginMetadataSnapshot: options.pluginMetadataSnapshot }
        : {}),
      ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
      allowWorkspaceScopedCurrent: true,
    });
    this.loadModels(
      options.plannedCatalogs
        ? { contents: options.modelsJsonContents ?? null, plannedCatalogs: options.plannedCatalogs }
        : prepared,
    );
    this.baseCatalogSnapshot = this.captureCatalogSnapshot();
    if (options.plannedCatalogs) {
      this.sourceSnapshot = this.baseCatalogSnapshot;
    }
  }

  private captureCatalogSnapshot(): ModelRegistryCatalogSnapshot {
    return {
      models: cloneRegistryModels(this.models),
      providerRequestConfigs: cloneMapValues(this.providerRequestConfigs),
      modelRequestHeaders: cloneMapValues(this.modelRequestHeaders),
      loadError: this.loadError,
      pluginMetadataSnapshot: this.pluginMetadataSnapshot,
      oauthProviders: [...this.authStorage.getOAuthProviders()],
    };
  }

  private restoreSourceCatalog(
    source: ModelRegistryCatalogSnapshot,
    selected?: ModelRegistryOptions["selectedModel"],
  ): void {
    const index = selected
      ? source.models.findIndex(
          (m) => m.provider === selected.provider && m.id === selected.modelId,
        )
      : -1;
    const model = source.models[index];
    this.modelScope = selected ? { source: source.models, index } : undefined;
    this.models = cloneRegistryModels(selected ? (model ? [model] : []) : source.models);
    this.providerRequestConfigs = cloneMapValues(source.providerRequestConfigs);
    this.modelRequestHeaders = cloneMapValues(source.modelRequestHeaders);
    this.loadError = source.loadError;
    this.pluginMetadataSnapshot = source.pluginMetadataSnapshot;
  }

  /** @deprecated Use createAsync or fromCapturedSources. Supported through 2026-12-31; removal ships in the first January 2027 stable release. */
  static create(
    this: void,
    authStorage: AuthStorage,
    modelsJsonPath: string,
    options: ModelRegistryOptions = {},
  ): ModelRegistry {
    if (options.pluginCatalogs === undefined && options.includePluginCatalogs !== false) {
      ModelRegistry.warnNativeCatalogRead("ModelRegistry.create", "ModelRegistry.createAsync");
    }
    return new ModelRegistry(authStorage, modelsJsonPath, options);
  }

  static async createAsync(
    this: void,
    authStorage: AuthStorage,
    modelsJsonPath: string,
    options: ModelRegistryOptions = {},
  ): Promise<ModelRegistry> {
    const prepared =
      !modelsJsonPath ||
      options.sourceSnapshot ||
      options.plannedCatalogs ||
      (options.modelsJsonContents !== undefined &&
        (options.pluginCatalogs !== undefined || options.includePluginCatalogs === false))
        ? undefined
        : await readModelRegistrySources(modelsJsonPath, options);
    return new ModelRegistry(authStorage, modelsJsonPath, options, undefined, prepared);
  }

  static fromCapturedSources(
    this: void,
    authStorage: AuthStorage,
    modelsJsonPath: string,
    options: ModelRegistryOptions & { pluginCatalogs: readonly PersistedPluginModelCatalog[] },
  ): ModelRegistry {
    return new ModelRegistry(authStorage, modelsJsonPath, options);
  }

  private static warnNativeCatalogRead(method: string, replacement: string): void {
    warnPluginSdkDeprecation({ family: "model-registry-native-read", method, replacement });
  }

  static inMemory(authStorage: AuthStorage): ModelRegistry {
    return new ModelRegistry(authStorage, undefined);
  }

  fork(
    authStorage: AuthStorage,
    publishedModels?: ReadonlyMap<string, readonly Model[]>,
    selectedModel?: ModelRegistryOptions["selectedModel"],
  ): ModelRegistry {
    return new ModelRegistry(
      authStorage,
      undefined,
      { sourceSnapshot: this, selectedModel },
      publishedModels,
    );
  }

  /** @deprecated Await refreshAsync for disk-backed catalogs. Supported through 2026-12-31; removal ships in the first January 2027 stable release. */
  refresh(): void {
    if (this.pluginCatalogs === undefined && this.modelsJsonPath) {
      ModelRegistry.warnNativeCatalogRead("ModelRegistry.refresh", "ModelRegistry.refreshAsync");
    }
    this.reload();
  }

  async refreshAsync(): Promise<void> {
    const prepared =
      this.modelsJsonPath &&
      (this.modelsJsonContents === undefined || this.pluginCatalogs === undefined)
        ? await readModelRegistrySources(this.modelsJsonPath, {
            config: this.config,
            modelsJsonContents: this.modelsJsonContents,
            pluginCatalogs: this.pluginCatalogs,
            staticProviderConfigs: this.staticProviderConfigs,
          })
        : undefined;
    this.reload(prepared);
  }

  private reload(prepared?: PreparedModelRegistrySources): void {
    this.providerRequestConfigs.clear();
    this.modelRequestHeaders.clear();
    this.loadError = undefined;

    resetModelRegistryRuntime(this);
    getAuthStorageOAuthProviderRegistry(this.authStorage).reset();

    if (this.sourceSnapshot) {
      this.restoreSourceCatalog(this.sourceSnapshot);
      for (const oauthProvider of this.sourceSnapshot.oauthProviders) {
        getAuthStorageOAuthProviderRegistry(this.authStorage).register(oauthProvider);
      }
    } else {
      this.loadModels(prepared);
      this.baseCatalogSnapshot = this.captureCatalogSnapshot();
    }

    for (const [providerName, config] of this.registeredProviders.entries()) {
      this.applyProviderConfig(providerName, config);
    }
  }

  getError(): string | undefined {
    return this.loadError;
  }

  getProviderMetadataOwners() {
    return this.pluginMetadataSnapshot?.owners;
  }

  private loadModels(prepared?: PreparedModelRegistrySources): void {
    const replace = this.config?.models?.mode === "replace";
    const declarations = normalizeProviderMapKeys(
      materializeConfiguredProviderCatalogModels(this.config?.models?.providers, {
        useListing: !replace,
        manifestPlugins: this.pluginMetadataSnapshot,
      }),
    );
    const contents = prepared ? prepared.contents : this.modelsJsonContents;
    const catalogs =
      prepared?.plannedCatalogs?.pluginCatalogs ?? prepared?.catalogs ?? this.pluginCatalogs;
    const customResult =
      !replace && this.modelsJsonPath && (contents !== null || prepared?.plannedCatalogs)
        ? this.loadCustomModels(this.modelsJsonPath, declarations, {
            contents: contents ?? undefined,
            parsed: prepared?.plannedCatalogs?.models,
            includePluginCatalogs: catalogs === undefined,
          })
        : emptyCustomModelsResult();
    const capturedPluginResult =
      !replace && catalogs?.length
        ? this.loadCapturedPluginCatalogs(catalogs, declarations)
        : emptyCustomModelsResult();
    const legacyWarning =
      prepared?.legacyWarning ??
      (!replace &&
      this.modelsJsonPath &&
      contents === undefined &&
      catalogs === undefined &&
      this.staticProviderConfigs === undefined
        ? legacyPluginModelCatalogWarning(dirname(this.modelsJsonPath))
        : undefined);
    const errors = [
      customResult.error ?? prepared?.rootError,
      capturedPluginResult.error,
      prepared?.catalogError,
      legacyWarning,
    ].filter((error): error is string => Boolean(error));

    if (errors.length > 0) {
      this.loadError = errors.join("\n\n");
      log.warn(`model catalog load issue: ${this.loadError}`);
    }

    const providers = mergeProviderSources(
      this.pluginMetadataSnapshot?.owners,
      replace
        ? {}
        : Object.fromEntries(
            Object.entries(this.staticProviderConfigs ?? {}).map(([provider, config]) => [
              provider,
              captureProviderSource(config, "static", this.pluginMetadataSnapshot?.owners),
            ]),
          ),
      capturedPluginResult.providers,
      customResult.providers,
    );
    const sourceFields = buildSourceModelFields(
      materializeConfiguredProviderCatalogModels(
        this.config && projectConfigOntoRuntimeSourceSnapshot(this.config).models?.providers,
        { manifestPlugins: this.pluginMetadataSnapshot, useListing: !replace },
      ),
    );
    for (const [providerId, configured] of Object.entries(declarations)) {
      const source = providers[providerId];
      const inherited =
        source && captureProviderSource(source, "composed", this.pluginMetadataSnapshot?.owners);
      const accepted = new Map(inherited?.models?.map((model) => [model.id, model]));
      const providerRoute =
        customResult.providers[providerId]?.auth === "none" ? configured : undefined;
      const current: RegistryProviderSources[string] = {
        api: configured.api ?? inherited?.api,
        baseUrl: configured.baseUrl,
        models: configured.models?.map((model) => {
          const saved = accepted.get(model.id);
          if (
            saved &&
            (providerRoute || model.api || model.baseUrl) &&
            !modelTransportRoutesPhysicallyMatch(saved, {
              api: model.api ?? providerRoute?.api,
              baseUrl: model.baseUrl ?? providerRoute?.baseUrl,
            })
          ) {
            delete saved.contextWindow;
            delete saved.contextTokens;
          }
          const route = {
            api: model.api ?? saved?.api ?? configured.api,
            baseUrl: model.baseUrl ?? saved?.baseUrl ?? configured.baseUrl,
          };
          const outputLimit = modelOutputLimitSource(
            model,
            route,
            this.pluginMetadataSnapshot?.owners,
          );
          return {
            ...model,
            ...route,
            maxTokensSource:
              outputLimit.maxTokens !== undefined
                ? (outputLimit.source ?? "configured")
                : saved &&
                    saved.maxTokens === model.maxTokens &&
                    modelTransportRoutesPhysicallyMatch(saved, route)
                  ? saved.maxTokensSource
                  : undefined,
            headers: sanitizeModelHeaders(model.headers),
          };
        }),
      };
      providers[providerId] = inherited
        ? mergeProviderModels(inherited, current, {
            providerId,
            modelIdMatching: "exact",
            sourceModelFields: sourceFields,
            owners: this.pluginMetadataSnapshot?.owners,
          })
        : current;
      this.providerRequestConfigs.delete(providerId);
      this.storeProviderRequestConfig(providerId, {
        apiKey: normalizeOptionalSecretInput(configured.apiKey),
        auth: configured.auth,
        authHeader: configured.authHeader,
        headers: sanitizeModelHeaders(configured.headers),
      });
    }
    let combined = parseRegistryRuntimeModels(providers, this.modelRequestHeaders);

    for (const oauthProvider of this.authStorage.getOAuthProviders()) {
      const cred = this.authStorage.get(oauthProvider.id);
      if (cred?.type === "oauth" && oauthProvider.modifyModels) {
        combined = oauthProvider.modifyModels(combined, cred);
      }
    }

    this.models = combined;
  }

  private loadCapturedPluginCatalogs(
    pluginCatalogs: readonly (
      | PersistedPluginModelCatalog
      | PlannedModelCatalogSources["pluginCatalogs"][number]
    )[],
    declarations: Record<string, ModelProviderConfig>,
  ): CustomModelsResult {
    let providers: RegistryProviderSources = {};
    const errors: string[] = [];
    for (const pluginCatalog of pluginCatalogs) {
      const result = this.loadCustomModels(
        `sqlite:plugin-model-catalog/${pluginCatalog.pluginId}`,
        declarations,
        {
          catalogPluginId: pluginCatalog.pluginId,
          ...("contents" in pluginCatalog
            ? { contents: pluginCatalog.contents }
            : { parsed: pluginCatalog.catalog }),
          includePluginCatalogs: false,
          requireGeneratedCatalog: true,
        },
      );
      providers = mergeProviderSources(
        this.pluginMetadataSnapshot?.owners,
        providers,
        result.providers,
      );
      if (result.error) {
        errors.push(result.error);
      }
    }
    return { providers, error: errors.join("\n\n") || undefined };
  }

  private loadCustomModels(
    modelsJsonPath: string,
    declarations: Record<string, ModelProviderConfig>,
    options: {
      catalogPluginId?: string;
      contents?: string;
      parsed?: unknown;
      includePluginCatalogs?: boolean;
      requireGeneratedCatalog?: boolean;
    } = {
      includePluginCatalogs: true,
    },
  ): CustomModelsResult {
    if (
      options.parsed === undefined &&
      options.contents === undefined &&
      !existsSync(modelsJsonPath)
    ) {
      return emptyCustomModelsResult();
    }

    try {
      const document =
        options.parsed === undefined
          ? parseModelCatalogJson(
              options.contents ?? readFileSync(modelsJsonPath, "utf-8"),
              options.requireGeneratedCatalog,
            )
          : cloneModelCatalogSource(options.parsed);
      const parsed =
        options.parsed !== undefined && options.requireGeneratedCatalog
          ? repairPluginModelCatalogDocument(document, copyModelOutputLimit).catalog
          : document;
      if (options.requireGeneratedCatalog === true && !isGeneratedPluginModelCatalog(parsed)) {
        return emptyCustomModelsResult();
      }

      if (options.requireGeneratedCatalog && this.config) {
        restorePluginModelSources(parsed, declarations);
      }
      const valid = validateModelsConfig.Check(parsed);
      const invalidCosts = valid ? undefined : omitInvalidModelCosts(parsed);
      if (!valid && !validateModelsConfig.Check(parsed)) {
        const errors =
          validateModelsConfig
            .Errors(parsed)
            .map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
            .join("\n") || "Unknown schema error";
        return emptyCustomModelsResult(
          `Invalid models.json schema:\n${errors}\n\nFile: ${modelsJsonPath}`,
        );
      }

      const providers =
        options.requireGeneratedCatalog === true
          ? readGeneratedPluginModelCatalogProviders({
              catalogPluginId: options.catalogPluginId,
              config: this.config,
              isProviderAvailable: (providerId) =>
                this.authStorage.hasAuth(normalizeProviderId(providerId)) ||
                hasUsableCustomProviderApiKey(this.config, providerId) ||
                resolveManagedSecretRefRuntimeProviderAuth({
                  cfg: this.config,
                  provider: providerId,
                }) !== undefined,
              parsedCatalog: parsed,
              pluginMetadataSnapshot: this.pluginMetadataSnapshot,
              providers: parsed.providers,
            })
          : parsed.providers;
      if (options.requireGeneratedCatalog === true && Object.keys(providers).length === 0) {
        return emptyCustomModelsResult();
      }

      const catalogWarnings: string[] = [];
      for (const [providerName, providerConfig] of Object.entries(providers)) {
        validateProviderModels(providerName, providerConfig, "catalog");
        if (invalidCosts?.size && providerConfig.models) {
          providerConfig.models = providerConfig.models.filter((model) => {
            if (!invalidCosts.has(model)) {
              return true;
            }
            const source = options.requireGeneratedCatalog
              ? "the provider's catalog source"
              : modelsJsonPath;
            catalogWarnings.push(
              `Skipped model ${providerName}/${model.id}: invalid cost. Fix or remove its cost block in ${source}, then refresh the model catalog.`,
            );
            return false;
          });
        }
      }

      const generated = options.requireGeneratedCatalog === true;
      let sourceProviders: RegistryProviderSources = {};
      for (const [providerName, providerConfig] of Object.entries(providers)) {
        if (generated && this.excludeGeneratedProviderIds.has(normalizeProviderId(providerName))) {
          continue;
        }
        if (!generated && (providerConfig.models ?? []).length > 0) {
          this.storeProviderRequestConfig(providerName, providerConfig);
        }
        sourceProviders[providerName] = generated
          ? captureProviderSource(providerConfig, "static", this.pluginMetadataSnapshot?.owners)
          : captureProviderSource(providerConfig, "authored", this.pluginMetadataSnapshot?.owners);
      }

      const pluginCatalogErrors = catalogWarnings.map(
        (warning) => `${warning}\nFile: ${modelsJsonPath}`,
      );
      if (options.includePluginCatalogs !== false) {
        let pluginCatalogs: readonly PersistedPluginModelCatalog[] = [];
        try {
          pluginCatalogs = loadPersistedPluginModelCatalogsReadOnly(dirname(modelsJsonPath));
        } catch (error) {
          pluginCatalogErrors.push(
            `Failed to load generated plugin model catalogs: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        const pluginResult = this.loadCapturedPluginCatalogs(pluginCatalogs, declarations);
        sourceProviders = mergeProviderSources(
          this.pluginMetadataSnapshot?.owners,
          pluginResult.providers,
          sourceProviders,
        );
        if (pluginResult.error) {
          pluginCatalogErrors.push(
            `${pluginResult.error}\nRun openclaw doctor --fix to repair persisted generated provider catalogs.`,
          );
        }
      }

      return { providers: sourceProviders, error: pluginCatalogErrors.join("\n\n") || undefined };
    } catch (error) {
      if (error instanceof SyntaxError) {
        if (options.requireGeneratedCatalog === true) {
          return emptyCustomModelsResult();
        }
        return emptyCustomModelsResult(
          `Failed to parse models.json: ${error.message}\n\nFile: ${modelsJsonPath}`,
        );
      }
      return emptyCustomModelsResult(
        `Failed to load models.json: ${error instanceof Error ? error.message : String(error)}\n\nFile: ${modelsJsonPath}`,
      );
    }
  }

  getAll(): Model[] {
    if (this.modelScope) {
      const models = cloneRegistryModels(this.modelScope.source);
      const selected = this.models[0];
      if (selected) {
        models[this.modelScope.index] = selected;
      }
      this.models = models;
      this.modelScope = undefined;
    }
    return this.models;
  }

  getAvailable(): Model[] {
    return this.getAll().filter((m) => this.hasConfiguredAuth(m));
  }

  find(provider: string, modelId: string): Model | undefined {
    const matches = (m: Model) => m.provider === provider && m.id === modelId;
    return this.models.find(matches) ?? (this.modelScope ? this.getAll().find(matches) : undefined);
  }

  hasConfiguredAuth(model: Model): boolean {
    return hasModelRegistryConfiguredAuth({
      model,
      providerConfig: this.getModelProviderRequestConfig(model),
      authStorage: this.authStorage,
    });
  }

  private getModelProviderRequestConfig(model: Model): ProviderRequestConfig | undefined {
    return scopeModelProviderRequestConfig(this.providerRequestConfigs.get(model.provider), model);
  }

  private storeProviderRequestConfig(
    providerName: string,
    config: Parameters<typeof projectProviderRequestConfig>[0],
  ): void {
    const projected = projectProviderRequestConfig(config);
    if (projected) {
      this.providerRequestConfigs.set(providerName, projected);
    }
  }

  async getApiKeyAndHeaders(model: Model): Promise<ResolvedRequestAuth> {
    return resolveModelRegistryRequestAuth({
      model,
      providerConfig: this.getModelProviderRequestConfig(model),
      modelHeaders: this.modelRequestHeaders.get(JSON.stringify([model.provider, model.id])),
      authStorage: this.authStorage,
    });
  }

  getProviderAuthStatus(provider: string): AuthStatus {
    const providerRequestConfig = this.providerRequestConfigs.get(provider);
    if (providerRequestConfig?.auth === "aws-sdk") {
      return { configured: true, source: "models_json_key", label: providerRequestConfig.auth };
    }

    const authStatus = this.authStorage.getAuthStatus(provider);
    if (authStatus.source) {
      return authStatus;
    }

    const providerApiKey = providerRequestConfig?.apiKey;
    if (!providerApiKey) {
      return authStatus;
    }

    if (providerApiKey.startsWith("!")) {
      return { configured: true, source: "models_json_command" };
    }

    if (process.env[providerApiKey]) {
      return { configured: true, source: "environment", label: providerApiKey };
    }

    return { configured: true, source: "models_json_key" };
  }

  getProviderDisplayName(provider: string): string {
    const registeredProvider = this.registeredProviders.get(provider);
    const oauthProvider = this.authStorage.getOAuthProviders().find((p) => p.id === provider);
    return (
      registeredProvider?.name ??
      registeredProvider?.oauth?.name ??
      oauthProvider?.name ??
      resolveProviderDisplayName(provider, { config: this.config ?? {}, owners: {} })
    );
  }

  async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return resolveModelRegistryProviderApiKey({
      provider,
      readProviderConfig: () => this.providerRequestConfigs.get(provider),
      authStorage: this.authStorage,
    });
  }

  isUsingOAuth(model: Model): boolean {
    const cred = this.authStorage.get(model.provider);
    return cred?.type === "oauth";
  }

  registerProvider(providerName: string, config: ProviderConfigInput): void {
    if (config.streamSimple && !config.api) {
      throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
    }
    validateProviderModels(providerName, config, "registration");
    this.applyProviderConfig(providerName, config);
    const existing = this.registeredProviders.get(providerName);
    if (!existing) {
      this.registeredProviders.set(providerName, config);
      return;
    }
    // SAFETY: These own keys come from the typed provider registration being merged.
    for (const k of Object.keys(config) as (keyof ProviderConfigInput)[]) {
      if (config[k] !== undefined) {
        // SAFETY: Both objects share ProviderConfigInput; each value keeps its original key.
        (existing as Record<string, unknown>)[k] = config[k];
      }
    }
  }

  /**
   * Unregister a previously registered provider.
   *
   * Removes the provider from the registry and reloads models from disk.
   * Also resets dynamic OAuth and API stream registrations before reapplying
   * remaining dynamic providers.
   * Has no effect if the provider was never registered.
   * @deprecated Use unregisterProviderAsync for disk-backed registries. Supported through 2026-12-31; removal ships in the first January 2027 stable release.
   */
  unregisterProvider(providerName: string): void {
    if (this.pluginCatalogs === undefined && this.modelsJsonPath) {
      ModelRegistry.warnNativeCatalogRead(
        "ModelRegistry.unregisterProvider",
        "ModelRegistry.unregisterProviderAsync",
      );
    }
    if (!this.registeredProviders.delete(providerName)) {
      return;
    }
    this.reload();
  }

  async unregisterProviderAsync(providerName: string): Promise<void> {
    if (!this.registeredProviders.delete(providerName)) {
      return;
    }
    await this.refreshAsync();
  }

  private applyProviderConfig(providerName: string, config: ProviderConfigInput): void {
    if (config.oauth) {
      const oauthProvider: OAuthProviderInterface = {
        ...config.oauth,
        id: providerName,
      };
      getAuthStorageOAuthProviderRegistry(this.authStorage).register(oauthProvider);
    }

    if (config.streamSimple) {
      const streamSimple = config.streamSimple;
      getModelRegistryRuntime(this).apiRegistry.registerApiProvider(
        {
          api: config.api!,
          stream: (model, context, options) => streamSimple(model, context, options),
          streamSimple,
        },
        `provider:${providerName}`,
      );
    }

    this.storeProviderRequestConfig(providerName, config);

    if (config.models && config.models.length > 0) {
      this.models = this.getAll().filter((m) => m.provider !== providerName);

      for (const modelDef of config.models) {
        const api = modelDef.api || config.api;
        storeModelHeaders(this.modelRequestHeaders, providerName, modelDef.id, modelDef.headers);

        this.models.push(
          createRegistryRuntimeModel(
            providerName,
            config,
            modelDef,
            api,
            undefined,
            this.pluginMetadataSnapshot?.owners,
          ),
        );
      }

      if (config.oauth?.modifyModels) {
        const cred = this.authStorage.get(providerName);
        if (cred?.type === "oauth") {
          this.models = config.oauth.modifyModels(this.models, cred);
        }
      }
    }
  }
}
