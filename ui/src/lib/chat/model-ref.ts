import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { isLegacyCodexProviderId } from "../../../../src/config/legacy-codex-provider.js";
import { normalizeAgentModelRefForConfig } from "../../../../src/config/model-input.js";
import { resolveCanonicalModelProviderId } from "../../../../src/shared/model-runtime-route.js";
import type { ModelCatalogEntry } from "../../api/types.ts";

export function normalizeChatModelProviderId(provider: string): string {
  const normalized = resolveCanonicalModelProviderId(provider);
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

/**
 * Builds a provider-qualified key for comparing server model pairs. The
 * server's provider is always preserved, including for namespaced model ids
 * that are absent from the catalog, so routes through different providers are
 * not mistaken for the saved selection.
 */
export function resolveChatModelIdentity(
  model: string | null | undefined,
  provider: string | null | undefined,
  _catalog: readonly ModelCatalogEntry[] = [],
): string {
  const trimmedModel = model?.trim() ?? "";
  if (!trimmedModel) {
    return "";
  }
  const rawProvider = provider?.trim();
  if (!rawProvider) {
    return chatModelKey(trimmedModel);
  }
  const normalizedProvider = normalizeChatModelProviderId(rawProvider);
  return normalizedProvider ? `${normalizedProvider}/${trimmedModel}` : chatModelKey(trimmedModel);
}

const CHAT_MODEL_RELEASE_DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;

/**
 * Removes a provider release-date suffix from a provider-qualified model
 * identity. Providers can report a dated response model id while the saved
 * choice uses the undated catalog id.
 */
export function stripChatModelReleaseDateSuffix(identity: string): string {
  const separator = identity.indexOf("/");
  if (separator <= 0) {
    return identity;
  }
  const model = identity.slice(separator + 1);
  const undatedModel = model.replace(CHAT_MODEL_RELEASE_DATE_SUFFIX, "");
  return undatedModel === model ? identity : `${identity.slice(0, separator)}/${undatedModel}`;
}

/**
 * True when the running reply model and the saved model are the same model.
 * The running identity may carry a provider release-date suffix that the saved
 * choice does not have, unless the catalog lists that dated id separately.
 */
export function isChatModelIdentityMatch(
  activeIdentity: string,
  savedIdentity: string,
  catalog: readonly ModelCatalogEntry[] = [],
): boolean {
  if (!activeIdentity || !savedIdentity) {
    return false;
  }
  if (activeIdentity === savedIdentity) {
    return true;
  }
  const undatedIdentity = stripChatModelReleaseDateSuffix(activeIdentity);
  if (undatedIdentity === activeIdentity || undatedIdentity !== savedIdentity) {
    return false;
  }
  return !catalog.some((entry) => chatModelKey(entry) === activeIdentity);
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
