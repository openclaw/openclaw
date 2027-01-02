import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import { isLegacyCodexProviderId } from "../../../../src/config/legacy-codex-provider.js";
import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";
import { discoveryOnlyModelRefs } from "../../../../src/shared/provider-names.generated.js";
import type { ModelCatalogEntry } from "../../api/types.ts";

export function requiresModelListing(value: string): boolean {
  const { model } = splitTrailingAuthProfile(value);
  return discoveryOnlyModelRefs.includes(normalizeAgentModelRefForConfig(model).toLowerCase());
}

export function hasCurrentModelListing(entry: ModelCatalogEntry): boolean {
  if (!entry.provider?.trim()) {
    const id = entry.id.trim().toLowerCase();
    return (
      entry.listingValidUntil === undefined &&
      !discoveryOnlyModelRefs.some((ref) => ref === id || ref.endsWith(`/${id}`))
    );
  }
  return entry.listingValidUntil !== undefined
    ? entry.listingValidUntil > Date.now()
    : !discoveryOnlyModelRefs.includes(chatModelKey(entry).toLowerCase());
}

export function normalizeChatModelProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return isLegacyCodexProviderId(normalized) ? "openai" : normalized;
}

export function chatModelKey(value: string | ModelCatalogEntry): string {
  if (typeof value !== "string") {
    return buildQualifiedChatModelValue(value.id, normalizeChatModelProviderId(value.provider));
  }
  const ref = parseProviderModelRef(value);
  return ref ? `${normalizeChatModelProviderId(ref.provider)}/${ref.model}` : value.trim();
}

export function buildQualifiedChatModelValue(model: string, provider?: string | null): string {
  const trimmedModel = model.trim();
  if (!trimmedModel) {
    return "";
  }
  const trimmedProvider = provider?.trim();
  if (!trimmedProvider) {
    return trimmedModel;
  }
  if (
    trimmedProvider.toLowerCase() === "openrouter" &&
    trimmedModel.toLowerCase().startsWith("openrouter/") &&
    !trimmedModel.includes("/", "openrouter/".length)
  ) {
    return trimmedModel;
  }
  return `${trimmedProvider}/${trimmedModel}`;
}

export function normalizeChatModelOverrideValue(
  value: string | null | undefined,
  catalog: ModelCatalogEntry[],
): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.includes("/")
    ? trimmed
    : resolveUniqueCatalogValueById(trimmed, catalog) || trimmed;
}

function resolveUniqueCatalogValueById(model: string, catalog: ModelCatalogEntry[]): string {
  const normalizedModel = model.trim();
  if (!normalizedModel) {
    return "";
  }

  const values = catalog
    .filter((entry) => entry.id.trim() === normalizedModel)
    .map((entry) => buildQualifiedChatModelValue(entry.id, entry.provider));
  const first = values[0] ?? "";
  return values.every((value) => chatModelKey(value) === chatModelKey(first)) ? first : "";
}

export function resolvePreferredServerChatModelValue(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalog: ModelCatalogEntry[],
): string {
  if (typeof model !== "string") {
    return "";
  }
  const trimmedModel = model.trim();
  if (!trimmedModel) {
    return "";
  }

  const trimmedProvider = provider?.trim();

  if (!trimmedProvider) {
    return normalizeChatModelOverrideValue(trimmedModel, catalog);
  }

  if (!trimmedModel.includes("/")) {
    const normalized = normalizeChatModelOverrideValue(trimmedModel, catalog);
    return normalized !== trimmedModel
      ? normalized
      : buildQualifiedChatModelValue(trimmedModel, trimmedProvider);
  }

  const normalizedProvider = normalizeChatModelProviderId(trimmedProvider);
  const serverProviderOwnsRawModelId = catalog.some(
    (entry) =>
      entry.id.trim() === trimmedModel &&
      normalizeChatModelProviderId(entry.provider) === normalizedProvider,
  );

  if (serverProviderOwnsRawModelId) {
    return buildQualifiedChatModelValue(trimmedModel, trimmedProvider);
  }

  const key = chatModelKey(trimmedModel);
  if (catalog.some((entry) => chatModelKey(entry) === key)) {
    return trimmedModel;
  }

  const matchedCatalogValue = resolveUniqueCatalogValueById(trimmedModel, catalog);
  if (matchedCatalogValue) {
    return matchedCatalogValue;
  }

  return trimmedModel;
}

function formatChatModelDisplay(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  const separator = trimmed.indexOf("/");
  if (separator <= 0) {
    return trimmed;
  }
  return `${trimmed.slice(separator + 1)} · ${trimmed.slice(0, separator)}`;
}

function formatRawCatalogLabel(entry: ModelCatalogEntry): string {
  const provider = entry.provider?.trim();
  return provider ? `${entry.id} · ${provider}` : entry.id;
}

function resolveCatalogDisplayName(entry: ModelCatalogEntry): string {
  let name = entry.name.trim();
  let alias = entry.alias?.trim();
  if (normalizeChatModelProviderId(entry.provider) === "clawrouter") {
    name = name.replace(/\s+via\s+clawrouter$/iu, "");
    alias = alias?.replace(/\s+via\s+clawrouter$/iu, "");
  }
  if (!name || !alias) {
    return name || alias || "";
  }
  const normalizedName = name.toLowerCase();
  const normalizedAlias = alias.toLowerCase();
  const family = normalizedName.replace(/[\s-]+\d+(?:\.\d+)*$/u, "");
  if (
    normalizedAlias === normalizedName ||
    (family !== normalizedName &&
      (family === normalizedAlias || family.endsWith(` ${normalizedAlias}`)))
  ) {
    return name;
  }
  return normalizedAlias.includes(normalizedName) ? alias : `${name} · ${alias}`;
}

type ChatModelDisplayLookup = ReadonlyMap<string, { label: string; brandedLabel?: string }>;

export function buildCatalogDisplayLookup(catalog: ModelCatalogEntry[]): ChatModelDisplayLookup {
  const nameToValues = new Map<string, Set<string>>();
  const nameProviderToValues = new Map<string, Set<string>>();
  const entries = catalog.map((entry) => {
    const name = resolveCatalogDisplayName(entry);
    return {
      entry,
      name,
      qualifiedKey: normalizeAgentModelRefForConfig(
        buildQualifiedChatModelValue(entry.id, entry.provider),
      ),
      nameKey: name.toLowerCase(),
      providerKey: `${name.toLowerCase()}\u0000${entry.provider?.trim().toLowerCase() ?? ""}`,
    };
  });

  for (const { name, qualifiedKey, nameKey, providerKey } of entries) {
    if (!name) {
      continue;
    }
    const nameValues = nameToValues.get(nameKey) ?? new Set<string>();
    nameValues.add(qualifiedKey);
    nameToValues.set(nameKey, nameValues);

    const nameProviderValues = nameProviderToValues.get(providerKey) ?? new Set<string>();
    nameProviderValues.add(qualifiedKey);
    nameProviderToValues.set(providerKey, nameProviderValues);
  }

  return new Map(
    entries.map(({ entry, name, qualifiedKey, nameKey, providerKey }) => {
      if (!name || (nameToValues.get(nameKey)?.size ?? 0) <= 1) {
        return [qualifiedKey, { label: name || formatRawCatalogLabel(entry) }];
      }
      const provider = entry.provider?.trim();
      if (!provider) {
        return [qualifiedKey, { label: `${name} · ${entry.id}` }];
      }
      const brandedLabel =
        (nameProviderToValues.get(providerKey)?.size ?? 0) > 1 ? `${name} · ${entry.id}` : name;
      return [qualifiedKey, { label: `${brandedLabel} · ${provider}`, brandedLabel }];
    }),
  );
}

export function formatCatalogChatModelDisplayFromLookup(
  value: string,
  displayLookup: ChatModelDisplayLookup,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  return (
    displayLookup.get(normalizeAgentModelRefForConfig(trimmed))?.label ??
    formatChatModelDisplay(trimmed)
  );
}

export function buildChatModelOptionFromLookup(
  entry: ModelCatalogEntry,
  displayLookup: ChatModelDisplayLookup,
): { value: string; label: string } {
  const value = buildQualifiedChatModelValue(entry.id, entry.provider);
  return {
    value,
    label:
      displayLookup.get(normalizeAgentModelRefForConfig(value))?.label ??
      formatRawCatalogLabel(entry),
  };
}
