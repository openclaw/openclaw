import { canonicalModelKey } from "@openclaw/model-catalog-core";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelDataMediaInputConfig as ModelMediaInputConfig } from "../../packages/llm-core/src/model-data.js";
import type { ModelApi } from "../config/model-config-vocabulary.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import {
  createBundledStaticCatalogModelResolver,
  listBundledCatalogRows,
} from "./embedded-agent-runner/model.static-catalog.js";

/**
 * Facts a bundled first-party catalog declares about the model itself. Route facts
 * (endpoint, store, prompt cache, strict tools, tiers) stay with the serving route.
 */
export type BundledModelIdentityFacts = {
  reasoning?: boolean;
  input?: ModelDefinitionConfig["input"];
  compat?: Pick<ModelCompatConfig, "codeMode" | "supportsTemperature">;
  mediaInput?: ModelMediaInputConfig;
  /** Canonical developer lineage the bundled catalog declares for this exact model. */
  family?: string;
};

export type BundledModelIdentityLookup = {
  /** Bundled catalog provider that serves the upstream model first-party. */
  provider: string;
  /** Wire API of the routed row; facts never cross request formats. */
  api: ModelApi;
  /** Exact upstream model id. */
  modelId: string;
};

/**
 * Looks up model-identity facts for rows that reach a bundled provider's model through
 * another route. Matching is exact: aliases, unknown and future ids inherit nothing.
 * Plugin enablement does not matter; the manifest describes the upstream model.
 */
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

/** Model facts every route inherits from the vendor row when its own row does not say. */
type VendorModelFacts = Pick<ModelCompatConfig, "requiresReasoningContentOnAssistantMessages"> & {
  reasoning?: boolean;
};

type CanonicalModelRows = {
  vendor: { provider: string; id: string } | null | undefined;
  reasoning: boolean | null | undefined;
};

function indexBundledRowsByCanonicalKey(): Map<string, CanonicalModelRows> {
  const rowsByKey = new Map<string, CanonicalModelRows>();
  for (const row of listBundledCatalogRows()) {
    const key = canonicalModelKey(row.id);
    const entry = rowsByKey.get(key) ?? { vendor: undefined, reasoning: undefined };
    if (row.vendor) {
      entry.vendor = entry.vendor === undefined ? row : null;
    }
    if (row.reasoning !== undefined) {
      entry.reasoning =
        entry.reasoning === undefined || entry.reasoning === row.reasoning ? row.reasoning : null;
    }
    rowsByKey.set(key, entry);
  }
  return rowsByKey;
}

/**
 * Resolves model facts for a route that serves a bundled model under its own id (a vendor-prefixed,
 * dated or tagged id maps to bundled rows by canonical key). Reasoning comes from the vendor row,
 * else from bundled rows that agree; the replay contract needs the vendor row over the same API.
 * Ladders, defaults and wire maps stay with the serving route. Ambiguous keys inherit nothing.
 */
export function createVendorModelFactsResolver(): (route: {
  provider?: string;
  id: string;
  api?: string;
}) => VendorModelFacts | undefined {
  const resolveModel = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true });
  let rowsByKey: Map<string, CanonicalModelRows> | undefined;
  return ({ provider, id, api }) => {
    rowsByKey ??= indexBundledRowsByCanonicalKey();
    const rows = rowsByKey.get(canonicalModelKey(id));
    const vendor = rows?.vendor;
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

/** The vendor's bundled row for a model a route serves under its own id. */
export type VendorModelRow = Pick<
  ModelDefinitionConfig,
  "id" | "reasoning" | "input" | "contextWindow" | "maxTokens" | "compat" | "mediaInput"
> & {
  /** Bundled provider that publishes the vendor row. */
  provider: string;
  api: string;
  thinkingLevelMap?: Record<string, string | null>;
};

/**
 * Looks up the vendor's bundled row for a model id by canonical key (vendor-prefixed, dated
 * or tagged ids match their base model). Returns nothing on the vendor's own route, for an
 * ambiguous key, or for a model no bundled vendor publishes. Callers translate the row into
 * their own wire contract; nothing here applies it.
 */
export function createVendorModelRowResolver(): (route: {
  provider?: string;
  modelId: string;
}) => VendorModelRow | undefined {
  const resolveModel = createBundledStaticCatalogModelResolver({ includeRuntimeDiscovery: true });
  let rowsByKey: Map<string, CanonicalModelRows> | undefined;
  return ({ provider, modelId }) => {
    rowsByKey ??= indexBundledRowsByCanonicalKey();
    const vendor = rowsByKey.get(canonicalModelKey(modelId))?.vendor;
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
