/**
 * Looks up model catalog entries and input capability support.
 */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isModelThinkingFormat } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { Model } from "../llm/types.js";
import {
  resolveProviderModelCatalogId,
  resolveProviderModelPolicySurface,
} from "../plugins/provider-model-routes.js";
import { indexFirstByKey } from "../shared/dedupe-by-key.js";
import type { ModelCatalogEntry, ModelInputType } from "./model-catalog.types.js";
import { modelTransportRoutesMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import { canonicalizeProviderModelId } from "./provider-model-route.js";

type ModelThinkingCompat = {
  thinkingFormat?: ModelCompatConfig["thinkingFormat"];
  supportedReasoningEfforts?: readonly string[] | null;
};

type ModelRunCapabilityEntry = {
  provider: string;
  id: string;
  api?: string;
  baseUrl?: string;
  input?: readonly ModelInputType[];
  compat?: unknown;
  /** True when the row's effort metadata came from the provider's live catalog. */
  catalogReasoningEfforts?: boolean;
};

export type PreparedModelThinkingCapability = Readonly<{
  provider: string;
  modelId: string;
  agentRuntime: string;
  /** Present only when the capability came from a physical provider route. */
  route?: Readonly<{ api: string; baseUrl: string }>;
  /** True when effort metadata came from the provider's live catalog, not config. */
  catalogReasoningEfforts?: boolean;
  compat: ModelThinkingCompat;
}>;

/** Projects only thinking policy fields from broader model compatibility metadata. */
export function projectModelThinkingCompat(compat: unknown): ModelThinkingCompat | undefined {
  const record = asOptionalRecord(compat);
  if (!record) {
    return undefined;
  }
  const projected: ModelThinkingCompat = {};
  if (typeof record.thinkingFormat === "string" && isModelThinkingFormat(record.thinkingFormat)) {
    projected.thinkingFormat = record.thinkingFormat;
  }
  if (record.supportedReasoningEfforts === null) {
    projected.supportedReasoningEfforts = null;
  } else if (isStringArray(record.supportedReasoningEfforts)) {
    projected.supportedReasoningEfforts = [...record.supportedReasoningEfforts];
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

/** Freezes thinking capability from the selected prepared catalog row. */
function prepareModelThinkingCapability(params: {
  entry: ModelRunCapabilityEntry | undefined;
  route?: Pick<ModelRunCapabilityEntry, "api" | "baseUrl">;
  agentRuntime: string;
}): PreparedModelThinkingCapability | undefined {
  const compat = projectModelThinkingCompat(params.entry?.compat);
  const provider = normalizeProviderId(params.entry?.provider ?? "");
  const modelId = normalizeOptionalString(params.entry?.id);
  const agentRuntime = normalizeLowercaseStringOrEmpty(params.agentRuntime);
  if (!compat || !provider || !modelId || !agentRuntime) {
    return undefined;
  }
  const routeSource = params.route ?? (agentRuntime === "openclaw" ? params.entry : undefined);
  const api = normalizeOptionalString(routeSource?.api);
  const baseUrl = normalizeOptionalString(routeSource?.baseUrl);
  if (agentRuntime === "openclaw" && (!api || !baseUrl)) {
    return undefined;
  }
  return {
    provider,
    modelId,
    agentRuntime,
    ...(api && baseUrl ? { route: { api, baseUrl } } : {}),
    ...(params.entry?.catalogReasoningEfforts ? { catalogReasoningEfforts: true } : {}),
    compat,
  };
}

/** Resolves prepared thinking metadata only for the exact final model route and harness. */
export function resolvePreparedModelThinkingCompat(params: {
  capability?: PreparedModelThinkingCapability;
  model: Pick<Model, "provider" | "id" | "api" | "baseUrl"> & {
    compat?: Model["compat"] | ModelThinkingCompat;
  };
  agentRuntime: string;
}): Pick<ModelCompatConfig, "thinkingFormat" | "supportedReasoningEfforts"> | undefined {
  const capability = params.capability;
  if (!capability) {
    return undefined;
  }
  const runtimeModelId = canonicalizeProviderModelId(capability.provider, params.model.id);
  const preparedModelId = canonicalizeProviderModelId(capability.provider, capability.modelId);
  if (
    normalizeProviderId(params.model.provider) !== capability.provider ||
    runtimeModelId !== preparedModelId ||
    normalizeLowercaseStringOrEmpty(params.agentRuntime) !== capability.agentRuntime ||
    (capability.route && !modelTransportRoutesMatch(params.model, capability.route))
  ) {
    return undefined;
  }
  const { supportedReasoningEfforts: efforts, ...compat } = capability.compat;
  if (efforts === undefined) {
    return compat;
  }
  // "none" disables reasoning; it is not an enabled effort tier. Harness-wide
  // tiers may cross auth routes, but only the selected route can allow "none".
  const routeEfforts = projectModelThinkingCompat(params.model.compat)?.supportedReasoningEfforts;
  // Catalog-derived efforts follow the runtime model's refreshed capabilities;
  // a cold runtime keeps the prepared row's snapshot.
  if (capability.catalogReasoningEfforts && routeEfforts !== undefined) {
    return {
      ...compat,
      supportedReasoningEfforts: routeEfforts === null ? undefined : routeEfforts.slice(),
    };
  }
  const enabledEfforts = efforts?.filter((effort) => effort !== "none");
  return {
    ...compat,
    // Unknown metadata clears earlier capabilities; runtime arrays belong to this model.
    supportedReasoningEfforts: capability.route
      ? efforts?.slice()
      : routeEfforts?.includes("none")
        ? ["none", ...(enabledEfforts ?? [])]
        : enabledEfforts,
  };
}

/** Projects the prepared capabilities needed by one selected run candidate. */
export function prepareModelRunCapabilities(
  [catalog, configuredCatalog]: readonly [
    readonly ModelRunCapabilityEntry[] | undefined,
    readonly ModelRunCapabilityEntry[],
  ],
  [provider, modelId, agentRuntime]: readonly [string, string, string],
) {
  const entry = findModelInCatalog(catalog ?? [], provider, modelId);
  const configuredEntry = findModelInCatalog(configuredCatalog, provider, modelId);
  return {
    modelHasVision: modelSupportsInput(entry, "image"),
    modelThinkingCapability: prepareModelThinkingCapability({
      entry: entry ?? configuredEntry,
      route: agentRuntime === "openclaw" ? (configuredEntry ?? entry) : undefined,
      agentRuntime,
    }),
  };
}

/** Returns whether a catalog entry declares support for an input modality. */
export function modelSupportsInput(
  entry: { input?: readonly ModelInputType[] } | undefined,
  input: ModelInputType,
): boolean {
  return entry?.input?.includes(input) ?? false;
}

/** Reuse the publication's first-wins index when the caller has already projected the captured rows. */
export function createCapturedModelLookup(
  source?: readonly ModelCatalogEntry[] | ReadonlyMap<string, ModelCatalogEntry>,
) {
  const keyOf = createModelCatalogIdentityKeyResolver();
  const byIdentity =
    source && "get" in source
      ? source
      : source?.length
        ? indexFirstByKey(source, keyOf)
        : undefined;
  if (!byIdentity?.size) {
    return undefined;
  }
  return (provider: string, id: string) => byIdentity.get(keyOf({ provider, id }));
}

/** Prefers canonical identity; the shipped SDK's case-insensitive fallback must be unique. */
export function findModelInCatalog<T extends Pick<ModelCatalogEntry, "provider" | "id">>(
  catalog: readonly T[],
  provider: string,
  modelId: string,
): T | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  const trimmedModelId = modelId.trim();
  // A session with no model has nothing to look up, and no provider policy to load.
  if (!normalizedProvider || !trimmedModelId) {
    return undefined;
  }
  const providerCatalog: T[] = [];
  let literal: T | undefined;
  catalog.some((entry) => {
    if (normalizeProviderId(entry.provider) !== normalizedProvider) {
      return false;
    }
    if (entry.id === trimmedModelId) {
      literal = entry;
      return true;
    }
    providerCatalog.push(entry);
    return false;
  });
  if (literal) {
    return literal;
  }
  // One synchronous lookup uses one policy owner instead of reloading it for every row.
  const surface = resolveProviderModelPolicySurface(normalizedProvider);
  const identityOf = (id: string) =>
    resolveProviderModelCatalogId({
      provider: normalizedProvider,
      modelId: splitTrailingAuthProfile(id).model,
      surface,
    }) ?? id;
  const identity = identityOf(trimmedModelId);
  const exact = providerCatalog.find((entry) => identityOf(entry.id) === identity);
  if (exact) {
    return exact;
  }
  const normalizedModelId = normalizeLowercaseStringOrEmpty(modelId);
  const matches = providerCatalog.filter(
    (entry) => normalizeLowercaseStringOrEmpty(entry.id) === normalizedModelId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Finds the row a CLI-native selector (for example Claude Code's `fable`)
 * resolves to, as published by the CLI's own model menu in `params.nativeModelAliases`.
 */
export function findModelByNativeAlias<
  T extends Pick<ModelCatalogEntry, "provider" | "id" | "params">,
>(catalog: readonly T[], provider: string, alias: string): T | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  const trimmed = alias.trim();
  const matches = catalog.filter((entry) => {
    const aliases = entry.params?.nativeModelAliases;
    return (
      normalizeProviderId(entry.provider) === normalizedProvider &&
      Array.isArray(aliases) &&
      aliases.includes(trimmed)
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Finds a model entry, requiring uniqueness when provider is omitted. */
export function findModelCatalogEntry(
  catalog: ModelCatalogEntry[],
  params: { provider?: string; modelId: string },
): ModelCatalogEntry | undefined {
  const modelId = normalizeOptionalString(params.modelId) ?? "";
  if (!modelId) {
    return undefined;
  }

  const provider = normalizeOptionalString(params.provider);
  if (provider) {
    return findModelInCatalog(catalog, provider, modelId);
  }

  const keyOf = createModelCatalogIdentityKeyResolver();
  const exact = catalog.filter(
    (entry) => keyOf(entry) === keyOf({ provider: entry.provider, id: modelId }),
  );
  const normalizedModelId = normalizeLowercaseStringOrEmpty(modelId);
  const matches = exact.length
    ? exact
    : catalog.filter((entry) => normalizeLowercaseStringOrEmpty(entry.id) === normalizedModelId);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Check if a model supports image input based on its catalog entry.
 */
export function modelSupportsVision(entry: ModelCatalogEntry | undefined): boolean {
  return modelSupportsInput(entry, "image");
}
