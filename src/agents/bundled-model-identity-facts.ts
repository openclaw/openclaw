import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelDataMediaInputConfig as ModelMediaInputConfig } from "../../packages/llm-core/src/model-data.js";
import type { ModelApi } from "../config/model-config-vocabulary.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import {
  createBundledStaticCatalogModelResolver,
  resolveBundledCatalogRowsByCanonicalKey,
} from "./embedded-agent-runner/model.static-catalog.js";

export type BundledModelIdentityFacts = {
  reasoning?: boolean;
  input?: ModelDefinitionConfig["input"];
  compat?: Pick<ModelCompatConfig, "codeMode" | "supportsTemperature">;
  mediaInput?: ModelMediaInputConfig;
  family?: string;
};

export type BundledModelIdentityLookup = {
  provider: string;
  api: ModelApi;
  modelId: string;
};

export function createBundledModelIdentityFactsResolver(): (
  lookup: BundledModelIdentityLookup,
) => BundledModelIdentityFacts | undefined {
  const resolveModel = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true });
  return ({ provider, api, modelId }) => {
    const model = resolveModel({ provider, modelId });
    if (
      !model ||
      model.provider !== normalizeProviderId(provider) ||
      model.id !== modelId ||
      model.api !== api
    ) {
      return undefined;
    }
    const { codeMode, supportsTemperature } = model.compat ?? {};
    const compat = {
      ...(codeMode !== undefined ? { codeMode } : {}),
      ...(supportsTemperature !== undefined ? { supportsTemperature } : {}),
    };
    const facts: BundledModelIdentityFacts = {
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(model.input?.length ? { input: model.input } : {}),
      ...(Object.keys(compat).length > 0 ? { compat } : {}),
      ...(model.mediaInput ? { mediaInput: model.mediaInput } : {}),
      ...(model.family ? { family: model.family } : {}),
    };
    return Object.keys(facts).length > 0 ? facts : undefined;
  };
}

type VendorModelFacts = Pick<ModelCompatConfig, "requiresReasoningContentOnAssistantMessages"> & {
  reasoning?: boolean;
};

function resolveVendorAlias(modelId: string) {
  switch (
    modelId
      .trim()
      .toLowerCase()
      .replace(/^mistral(?:ai)?\//, "")
  ) {
    case "nemochonk-nano-95b-a7b-preview":
    case "mistral-5-nano":
      return { provider: "mistral", id: "mistral-5-nano" };
    case "nemochonk-flash-422b-a24b-preview":
    case "mistral-5-flash":
      return { provider: "mistral", id: "mistral-5-flash" };
    default:
      return undefined;
  }
}

export function createVendorModelFactsResolver(): (route: {
  provider?: string;
  id: string;
  api?: string;
}) => VendorModelFacts | undefined {
  const resolveModel = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true });
  return ({ provider, id, api }) => {
    const alias = resolveVendorAlias(id);
    const rows = alias ? undefined : resolveBundledCatalogRowsByCanonicalKey(id);
    const vendor = alias ?? rows?.vendor;
    if (
      vendor &&
      provider !== undefined &&
      normalizeProviderId(vendor.provider) === normalizeProviderId(provider)
    ) {
      return undefined;
    }
    const model = vendor
      ? resolveModel({ provider: vendor.provider, modelId: vendor.id })
      : undefined;
    const reasoning =
      typeof model?.reasoning === "boolean" ? model.reasoning : (rows?.reasoning ?? undefined);
    const replay =
      model?.api === api ? model?.compat?.requiresReasoningContentOnAssistantMessages : undefined;
    const facts: VendorModelFacts = {
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(replay !== undefined ? { requiresReasoningContentOnAssistantMessages: replay } : {}),
    };
    return Object.keys(facts).length > 0 ? facts : undefined;
  };
}

let resolveSharedVendorModelFacts: ReturnType<typeof createVendorModelFactsResolver> | undefined;

export function resolveVendorModelFacts(
  route: Parameters<ReturnType<typeof createVendorModelFactsResolver>>[0],
) {
  return (resolveSharedVendorModelFacts ??= createVendorModelFactsResolver())(route);
}

export type VendorModelRow = Pick<
  ModelDefinitionConfig,
  "id" | "reasoning" | "input" | "contextWindow" | "maxTokens" | "compat" | "mediaInput"
> & {
  provider: string;
  api: string;
  thinkingLevelMap?: Record<string, string | null>;
};

export function createVendorModelRowResolver(): (route: {
  provider?: string;
  modelId: string;
}) => VendorModelRow | undefined {
  const resolveModel = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true });
  return ({ provider, modelId }) => {
    const vendor =
      resolveVendorAlias(modelId) ?? resolveBundledCatalogRowsByCanonicalKey(modelId)?.vendor;
    if (
      !vendor ||
      (provider !== undefined &&
        normalizeProviderId(vendor.provider) === normalizeProviderId(provider))
    ) {
      return undefined;
    }
    const model = resolveModel({ provider: vendor.provider, modelId: vendor.id });
    if (!model) {
      return undefined;
    }
    return {
      provider: vendor.provider,
      id: model.id,
      api: model.api,
      reasoning: model.reasoning,
      input: model.input,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(model.compat ? { compat: model.compat } : {}),
      ...(model.mediaInput ? { mediaInput: model.mediaInput } : {}),
      ...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
    };
  };
}

let resolveSharedVendorModelRow: ReturnType<typeof createVendorModelRowResolver> | undefined;

export function resolveVendorModelRow(
  route: Parameters<ReturnType<typeof createVendorModelRowResolver>>[0],
) {
  return (resolveSharedVendorModelRow ??= createVendorModelRowResolver())(route);
}

export function resolveOpenAICompatibleModelDefaults(
  modelId: string,
): Pick<ModelDefinitionConfig, "input" | "reasoning" | "compat" | "thinkingLevelMap"> | undefined {
  if (!resolveVendorAlias(modelId)) {
    return undefined;
  }
  const row = resolveVendorModelRow({ modelId });
  if (!row) {
    return undefined;
  }
  return {
    input: [...row.input],
    reasoning: row.reasoning,
    thinkingLevelMap: row.thinkingLevelMap,
    compat: {
      defaultThinkingLevel: row.compat?.defaultThinkingLevel,
      thinkingLevels: row.compat?.thinkingLevels,
      supportsReasoningEffort: true,
      supportsDeveloperRole: false,
      requiresToolResultName: true,
    },
  };
}
