import {
  buildManifestModelProviderConfig,
  readManifestProviderDefaultModelRef,
  type ProviderCatalogContext,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const FIREWORKS_MODEL_RESOURCE =
  /^(?:accounts\/([\w.-]+)\/(models|routers|deployments)|([\w.-]+))\/([\w.-]+)$/;

const FIREWORKS_MANIFEST_PROVIDER = buildManifestModelProviderConfig({
  providerId: "fireworks",
  catalog: manifest.modelCatalog.providers.fireworks,
});
export const FIREWORKS_DEFAULT_MODEL_REF = readManifestProviderDefaultModelRef(
  manifest,
  "fireworks",
)!;

export const FIREWORKS_BASE_URL = FIREWORKS_MANIFEST_PROVIDER.baseUrl;
export const FIREWORKS_DEFAULT_MODEL_ID = FIREWORKS_DEFAULT_MODEL_REF.slice("fireworks/".length);

export function isFireworksNativeModel(
  model: { api?: string; baseUrl?: string } | undefined,
  sourceApi = model?.api,
): boolean {
  if (sourceApi !== "openai-completions" || !model?.baseUrl) {
    return false;
  }
  return URL.parse(model.baseUrl)?.href.replace(/\/+$/u, "") === FIREWORKS_BASE_URL;
}

const FIREWORKS_DEFAULT_MODEL = FIREWORKS_MANIFEST_PROVIDER.models.find(
  (model) => model.id === FIREWORKS_DEFAULT_MODEL_ID,
);
if (!FIREWORKS_DEFAULT_MODEL) {
  throw new Error(`Missing Fireworks modelCatalog row ${FIREWORKS_DEFAULT_MODEL_ID}`);
}

export const FIREWORKS_DEFAULT_CONTEXT_WINDOW = FIREWORKS_DEFAULT_MODEL.contextWindow;
export const FIREWORKS_DEFAULT_MAX_TOKENS = FIREWORKS_DEFAULT_MODEL.maxTokens;

export function isFireworksCatalogModelId(modelId: string): boolean {
  return FIREWORKS_MANIFEST_PROVIDER.models.some((model) => model.id === modelId);
}

export function buildFireworksCatalogModels(): ModelDefinitionConfig[] {
  return FIREWORKS_MANIFEST_PROVIDER.models;
}

export function buildFireworksProvider(
  manifestModelDefaults?: ProviderCatalogContext["manifestModelDefaults"],
): ModelProviderConfig {
  return buildManifestModelProviderConfig({
    providerId: "fireworks",
    catalog: manifest.modelCatalog.providers.fireworks,
    manifestModelDefaults,
  });
}

export function withFireworksCatalogNames(provider: ModelProviderConfig): ModelProviderConfig {
  if (!isFireworksNativeModel(provider)) {
    return provider;
  }
  const usedNames = new Set(provider.models.map(({ name }) => name.toLowerCase()));
  const models = provider.models.map((model) => {
    if (model.name !== model.id) {
      return model;
    }
    const [, account, resource, namespace, label] = FIREWORKS_MODEL_RESOURCE.exec(model.id) ?? [];
    if (!label) {
      return model;
    }
    const qualifier = resource ? `${account} ${resource}` : namespace;
    const name = [label, `${label} (${qualifier})`].find(
      (candidate) => !usedNames.has(candidate.toLowerCase()),
    );
    if (!name) {
      return model;
    }
    usedNames.add(name.toLowerCase());
    return { ...model, name };
  });
  return { ...provider, models };
}
