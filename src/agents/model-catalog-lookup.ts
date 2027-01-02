import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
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
  catalogReasoningEfforts?: boolean;
};

export type PreparedModelThinkingCapability = Readonly<{
  provider: string;
  modelId: string;
  agentRuntime: string;
  route?: Readonly<{ api: string; baseUrl: string }>;
  catalogReasoningEfforts?: boolean;
  compat: ModelThinkingCompat;
}>;

// Prepared overlays carry transport facts only. Replaying a full profile here
// would overwrite the policy selected for the actual runtime model.
function projectModelThinkingCompat(compat: unknown): ModelThinkingCompat | undefined {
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
  const routeEfforts = projectModelThinkingCompat(params.model.compat)?.supportedReasoningEfforts;
  if (capability.catalogReasoningEfforts && routeEfforts !== undefined) {
    return {
      ...compat,
      supportedReasoningEfforts: routeEfforts === null ? undefined : routeEfforts.slice(),
    };
  }
  const enabledEfforts = efforts?.filter((effort) => effort !== "none");
  return {
    ...compat,
    supportedReasoningEfforts: capability.route
      ? efforts?.slice()
      : routeEfforts?.includes("none")
        ? ["none", ...(enabledEfforts ?? [])]
        : enabledEfforts,
  };
}

export function prepareModelRunCapabilities({
  entry,
  configuredEntry,
  agentRuntime,
}: {
  entry: ModelRunCapabilityEntry | undefined;
  configuredEntry?: ModelRunCapabilityEntry;
  agentRuntime: string;
}) {
  const route = agentRuntime === "openclaw" ? configuredEntry : undefined;
  // Visibility can retain a discovered variant even when the provider selects another endpoint.
  // Never attach that variant's thinking controls to the configured transport.
  const thinkingEntry =
    entry && (!route || modelTransportRoutesMatch(entry, route)) ? entry : configuredEntry;
  return {
    modelHasVision: modelSupportsInput(entry, "image"),
    modelThinkingCapability: prepareModelThinkingCapability({
      entry: thinkingEntry,
      route,
      agentRuntime,
    }),
  };
}

export function modelSupportsInput(
  entry: { input?: readonly ModelInputType[] } | undefined,
  input: ModelInputType,
): boolean {
  return entry?.input?.includes(input) ?? false;
}

export function resolveModelCatalogIdentityKey(
  entry: Pick<ModelCatalogEntry, "provider" | "id">,
): string {
  return resolveModelCatalogIdentityKeyWithPolicies(entry);
}

export function createModelCatalogIdentityKeyResolver() {
  const policies = new Map<string, ReturnType<typeof resolveProviderModelPolicySurface>>();
  return (entry: Pick<ModelCatalogEntry, "provider" | "id">) =>
    resolveModelCatalogIdentityKeyWithPolicies(entry, policies);
}

function resolveModelCatalogIdentityKeyWithPolicies(
  entry: Pick<ModelCatalogEntry, "provider" | "id">,
  policies?: Map<string, ReturnType<typeof resolveProviderModelPolicySurface>>,
): string {
  const provider = normalizeProviderId(entry.provider);
  const modelId = splitTrailingAuthProfile(entry.id).model;
  let surface = policies?.get(provider);
  if (policies && surface === undefined) {
    surface = resolveProviderModelPolicySurface(provider);
    policies.set(provider, surface);
  }
  const id =
    resolveProviderModelCatalogId({
      provider,
      modelId,
      surface,
    }) ?? entry.id;
  return JSON.stringify([provider, id]);
}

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

export function findSelectedCatalogEntry<
  T extends Pick<ModelCatalogEntry, "provider" | "id">,
>(params: { catalog?: readonly T[]; provider: string; model: string }): T | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  // Selection already resolved the provider. A repeated prefix can be
  // literal, so a partial refresh must not substitute a different model.
  const modelId = params.model.trim();
  return params.catalog?.find(
    (entry) =>
      normalizeProviderId(entry.provider) === normalizedProvider && entry.id.trim() === modelId,
  );
}

export function resolveLiteralCatalogModel(
  raw: string,
  catalog: readonly ModelCatalogEntry[],
  profiles?: Readonly<Record<string, unknown>>,
) {
  const ref = raw.includes("@") ? parseProviderModelRef(raw) : null;
  if (!ref || !findSelectedCatalogEntry({ catalog, ...ref })) {
    return undefined;
  }
  const { profile } = splitTrailingAuthProfile(raw);
  const provider = normalizeProviderId(ref.provider);
  const qualifier = profile?.split(":", 1)[0];
  if (
    profile &&
    ((qualifier && profile.includes(":") && normalizeProviderId(qualifier) === provider) ||
      Object.hasOwn(profiles ?? {}, profile))
  ) {
    return undefined;
  }
  return { provider, model: ref.model };
}

export function findModelInCatalog<T extends Pick<ModelCatalogEntry, "provider" | "id">>(
  catalog: readonly T[],
  provider: string,
  modelId: string,
): T | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  const trimmedModelId = modelId.trim();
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

export function modelSupportsVision(entry: ModelCatalogEntry | undefined): boolean {
  return modelSupportsInput(entry, "image");
}
