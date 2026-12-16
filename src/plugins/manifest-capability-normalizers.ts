import type {
  MediaUnderstandingCapability,
  MediaUnderstandingProviderMetadata,
} from "../../packages/media-understanding-common/src/types.js";
import {
  isRecord,
  omitUndefinedFields,
} from "../../packages/normalization-core/src/record-coerce.js";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import {
  normalizeOptionalTrimmedStringList,
  normalizeTrimmedStringList,
  normalizeUniqueTrimmedStringList,
} from "../../packages/normalization-core/src/string-normalization.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import {
  PLUGIN_MANIFEST_CONTRACT_KEYS,
  TRANSCRIPT_SOURCE_LOCATOR_FIELDS,
} from "./manifest-contract-keys.js";
import type {
  DecisionProviderCapabilities,
  PluginManifest,
  PluginManifestCapabilityProviderAuthSignal,
  PluginManifestCapabilityProviderConfigSignal,
  PluginManifestCapabilityProviderMetadata,
  PluginManifestCapabilityProviderModeConfigSignal,
  PluginManifestCatalog,
  PluginManifestConfigArgvPath,
  PluginManifestConfigContracts,
  PluginManifestConfigLiteral,
  PluginManifestContracts,
  PluginManifestDangerousConfigFlag,
  PluginManifestDecisionModel,
  PluginManifestMcpServer,
  PluginManifestOnboardingScope,
  PluginManifestProviderAuthChoice,
  PluginManifestProviderBaseUrlGuard,
  PluginManifestProviderEndpoint,
  PluginManifestRecipe,
  PluginManifestSecretInputContracts,
  PluginManifestSecretInputPath,
  PluginManifestToolMetadata,
  PluginManifestToolProfile,
  PluginManifestTranscriptSource,
} from "./manifest-types.js";

export function normalizeProviderAssistantVisibility(
  value: unknown,
): PluginManifestProviderAuthChoice["assistantVisibility"] {
  return value === "visible" || value === "manual-only" || value === "detected-only"
    ? value
    : undefined;
}

export function isPluginManifestOnboardingScope(
  value: unknown,
): value is PluginManifestOnboardingScope {
  return value === "text-inference" || value === "image-generation" || value === "music-generation";
}

function normalizeDecisionCapabilities(value: unknown): DecisionProviderCapabilities | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.questionTypes) ||
    value.questionTypes.length === 0 ||
    value.questionTypes.length > 3 ||
    !value.questionTypes.every(
      (kind) => kind === "boolean" || kind === "choice" || kind === "score",
    )
  ) {
    return undefined;
  }
  const capabilities: DecisionProviderCapabilities = {
    questionTypes: [...new Set<"boolean" | "choice" | "score">(value.questionTypes)],
  };
  for (const key of [
    "maxQuestions",
    "maxChoiceAlternatives",
    "maxScoreLevels",
    "maxInputTokens",
  ] as const) {
    const limit = value[key];
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
      capabilities[key] = limit;
    }
  }
  if (
    value.inputTokenScope === "encoded-question" ||
    value.inputTokenScope === "state-plus-each-criterion"
  ) {
    capabilities.inputTokenScope = value.inputTokenScope;
  }
  if (typeof value.requiresBooleanCriteria === "boolean") {
    capabilities.requiresBooleanCriteria = value.requiresBooleanCriteria;
  }
  if (value.confidence === "provider-specific" || value.confidence === "none") {
    capabilities.confidence = value.confidence;
  }
  return capabilities;
}

export function normalizeManifestDecisionModels(
  value: unknown,
  providers: readonly string[] | undefined,
): PluginManifestDecisionModel[] | undefined {
  const seen = new Set<string>();
  return normalizeManifestObjectList(value, (entry) => {
    const provider = normalizeOptionalString(entry.provider);
    const id = normalizeOptionalString(entry.id);
    const name = normalizeOptionalString(entry.name);
    if (!provider || !id || !name || !providers?.includes(provider)) {
      return undefined;
    }
    const ref = `${provider}/${id}`;
    if (seen.has(ref)) {
      return undefined;
    }
    const capabilities = normalizeDecisionCapabilities(entry.capabilities);
    seen.add(ref);
    return { provider, id, name, ...(capabilities ? { capabilities } : {}) };
  });
}

export function normalizeManifestProviderEndpoints(
  value: unknown,
): PluginManifestProviderEndpoint[] | undefined {
  return normalizeManifestObjectList(value, (rawEndpoint) => {
    const endpointClass = normalizeOptionalString(rawEndpoint.endpointClass);
    if (!endpointClass) {
      return undefined;
    }
    const hosts = normalizeOptionalTrimmedStringList(rawEndpoint.hosts)?.map((host) =>
      host.toLowerCase(),
    );
    const hostSuffixes = normalizeOptionalTrimmedStringList(rawEndpoint.hostSuffixes)?.map((host) =>
      host.toLowerCase(),
    );
    const baseUrls = normalizeOptionalTrimmedStringList(rawEndpoint.baseUrls);
    if (!hosts && !hostSuffixes && !baseUrls) {
      return undefined;
    }
    return omitUndefinedFields({
      endpointClass,
      hosts,
      hostSuffixes,
      baseUrls,
      googleVertexRegion: normalizeOptionalString(rawEndpoint.googleVertexRegion),
      googleVertexRegionHostSuffix: normalizeOptionalString(
        rawEndpoint.googleVertexRegionHostSuffix,
      )?.toLowerCase(),
    });
  });
}

export function normalizeManifestProviderAuthAliases(
  value: unknown,
): PluginManifest["providerAuthAliases"] {
  return normalizeManifestRecord(value, (entry) => {
    if (typeof entry === "string") {
      return normalizeOptionalString(entry);
    }
    if (isRecord(entry)) {
      const provider = normalizeOptionalString(entry.provider);
      const baseUrls = normalizeTrimmedStringList(entry.baseUrls);
      if (provider && baseUrls.length > 0) {
        return { provider, baseUrls };
      }
    }
    return undefined;
  });
}

function isPluginToolProfile(profile: string): profile is PluginManifestToolProfile {
  return (
    profile === "minimal" || profile === "coding" || profile === "messaging" || profile === "full"
  );
}

export function normalizeStringListRecord(value: unknown): Record<string, string[]> | undefined {
  return normalizeManifestRecord(value, normalizeOptionalTrimmedStringList);
}

export function normalizeManifestStringRecord(value: unknown): Record<string, string> | undefined {
  return normalizeManifestRecord(value, normalizeOptionalString);
}

export function normalizeManifestMcpServers(
  value: unknown,
): Record<string, PluginManifestMcpServer> | undefined {
  return normalizeNamedMetadataRecord(value, (server) => ({ ...server }));
}

function normalizeManifestRecord<T>(
  value: unknown,
  normalizeEntry: (entry: unknown, id: string) => T | undefined,
): Record<string, T> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, T> = Object.create(null);
  for (const [rawId, rawEntry] of Object.entries(value)) {
    const id = normalizeOptionalString(rawId) ?? "";
    const entry = !id || isBlockedObjectKey(id) ? undefined : normalizeEntry(rawEntry, id);
    if (entry) {
      normalized[id] = entry;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeNamedMetadataRecord<T>(
  value: unknown,
  normalizeEntry: (entry: Record<string, unknown>, id: string) => T | undefined,
): Record<string, T> | undefined {
  return normalizeManifestRecord(value, (entry, id) =>
    isRecord(entry) ? normalizeEntry(entry, id) : undefined,
  );
}

export function normalizeManifestObjectList<T>(
  value: unknown,
  normalizeEntry: (entry: Record<string, unknown>) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const normalized: T[] = [];
  for (const entry of value) {
    const result = isRecord(entry) ? normalizeEntry(entry) : undefined;
    if (result !== undefined) {
      normalized.push(result);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

export function normalizeManifestTranscriptSources(
  value: unknown,
  ownedProviders: readonly string[] = [],
): Record<string, PluginManifestTranscriptSource> | undefined {
  return normalizeNamedMetadataRecord(value, (entry, id) => {
    if (!ownedProviders.includes(id)) {
      return undefined;
    }
    const name = normalizeOptionalString(entry.name);
    const raw = entry.autoStart;
    const autoStart: PluginManifestTranscriptSource["autoStart"] =
      isRecord(raw) &&
      Object.entries(raw).every(
        ([key, mode]) =>
          TRANSCRIPT_SOURCE_LOCATOR_FIELDS.some((locator) => locator === key) &&
          (mode === "optional" || mode === "required"),
      )
        ? Object.fromEntries(Object.entries(raw))
        : undefined;
    return name || autoStart
      ? { ...(name ? { name } : {}), ...(autoStart ? { autoStart } : {}) }
      : undefined;
  });
}

function isMediaUnderstandingCapability(value: string): value is MediaUnderstandingCapability {
  return value === "image" || value === "audio" || value === "video";
}

function normalizeMediaUnderstandingRecord<T>(
  value: unknown,
  normalizeValue: (value: unknown) => T | undefined,
): Partial<Record<MediaUnderstandingCapability, T>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Partial<Record<MediaUnderstandingCapability, T>> = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (!isMediaUnderstandingCapability(rawKey)) {
      continue;
    }
    const entry = normalizeValue(rawValue);
    if (entry !== undefined) {
      normalized[rawKey] = entry;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeMediaUnderstandingCapabilities(
  value: unknown,
): MediaUnderstandingCapability[] | undefined {
  const values = normalizeTrimmedStringList(value).filter(isMediaUnderstandingCapability);
  return values.length > 0 ? values : undefined;
}

function normalizeMediaUnderstandingNativeDocumentInputs(value: unknown): Array<"pdf"> | undefined {
  const values = normalizeTrimmedStringList(value).filter((entry) => entry === "pdf");
  return values.length > 0 ? values : undefined;
}

function normalizeMediaUnderstandingDocumentModels(
  value: unknown,
): MediaUnderstandingProviderMetadata["documentModels"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const pdfRaw = value.pdf;
  if (!isRecord(pdfRaw)) {
    return undefined;
  }
  const pdf = optionalManifestFields({
    textExtraction: normalizeOptionalString(pdfRaw.textExtraction),
    image: pdfRaw.image === false ? (false as const) : normalizeOptionalString(pdfRaw.image),
  });
  return pdf ? { pdf } : undefined;
}

export function normalizeMediaUnderstandingProviderMetadata(
  value: unknown,
): Record<string, MediaUnderstandingProviderMetadata> | undefined {
  return normalizeNamedMetadataRecord(value, (rawMetadata) =>
    optionalManifestFields({
      capabilities: normalizeMediaUnderstandingCapabilities(rawMetadata.capabilities),
      defaultModels: normalizeMediaUnderstandingRecord(
        rawMetadata.defaultModels,
        normalizeOptionalString,
      ),
      autoPriority: normalizeMediaUnderstandingRecord(rawMetadata.autoPriority, (priority) =>
        typeof priority === "number" && Number.isFinite(priority) ? priority : undefined,
      ),
      nativeDocumentInputs: normalizeMediaUnderstandingNativeDocumentInputs(
        rawMetadata.nativeDocumentInputs,
      ),
      documentModels: normalizeMediaUnderstandingDocumentModels(rawMetadata.documentModels),
    }),
  );
}

function normalizeProviderBaseUrlGuard(
  value: unknown,
): PluginManifestProviderBaseUrlGuard | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const provider = normalizeOptionalString(value.provider);
  const allowedBaseUrls = normalizeTrimmedStringList(value.allowedBaseUrls);
  if (!provider || allowedBaseUrls.length === 0) {
    return undefined;
  }
  const defaultBaseUrl = normalizeOptionalString(value.defaultBaseUrl);
  return {
    provider,
    ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
    allowedBaseUrls,
  };
}

function normalizeCapabilityProviderModeConfigSignal(
  value: unknown,
): PluginManifestCapabilityProviderModeConfigSignal | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return optionalManifestFields({
    path: normalizeOptionalString(value.path),
    default: normalizeOptionalString(value.default),
    allowed: normalizeOptionalTrimmedStringList(value.allowed),
    disallowed: normalizeOptionalTrimmedStringList(value.disallowed),
  });
}

function normalizeCapabilityProviderMetadataEntry(
  rawMetadata: Record<string, unknown>,
): PluginManifestCapabilityProviderMetadata | undefined {
  return optionalManifestFields<PluginManifestCapabilityProviderMetadata>({
    aliases: normalizeOptionalTrimmedStringList(rawMetadata.aliases),
    authProviders: normalizeOptionalTrimmedStringList(rawMetadata.authProviders),
    authSignals: normalizeManifestObjectList<PluginManifestCapabilityProviderAuthSignal>(
      rawMetadata.authSignals,
      (rawSignal) => {
        const provider = normalizeOptionalString(rawSignal.provider);
        if (!provider) {
          return undefined;
        }
        return omitUndefinedFields({
          provider,
          providerBaseUrl: normalizeProviderBaseUrlGuard(rawSignal.providerBaseUrl),
        });
      },
    ),
    configSignals: normalizeManifestObjectList<PluginManifestCapabilityProviderConfigSignal>(
      rawMetadata.configSignals,
      (rawSignal) => {
        const rootPath = normalizeOptionalString(rawSignal.rootPath);
        if (!rootPath) {
          return undefined;
        }
        const required = normalizeOptionalTrimmedStringList(rawSignal.required);
        const requiredAny = normalizeOptionalTrimmedStringList(rawSignal.requiredAny);
        const mode = normalizeCapabilityProviderModeConfigSignal(rawSignal.mode);
        return required || requiredAny || mode
          ? omitUndefinedFields({
              rootPath,
              overlayPath: normalizeOptionalString(rawSignal.overlayPath),
              overlayMapPath: normalizeOptionalString(rawSignal.overlayMapPath),
              required,
              requiredAny,
              mode,
            })
          : undefined;
      },
    ),
    referenceAudioInputs: rawMetadata.referenceAudioInputs === true ? true : undefined,
  });
}

export function normalizeCapabilityProviderMetadata(
  value: unknown,
): Record<string, PluginManifestCapabilityProviderMetadata> | undefined {
  return normalizeNamedMetadataRecord(value, normalizeCapabilityProviderMetadataEntry);
}

export function normalizePluginToolMetadata(
  value: unknown,
): Record<string, PluginManifestToolMetadata> | undefined {
  return normalizeNamedMetadataRecord(value, (rawMetadata) => {
    const providerMetadata = normalizeCapabilityProviderMetadataEntry(rawMetadata);
    const profiles = normalizeTrimmedStringList(rawMetadata.profiles).filter(isPluginToolProfile);
    const policyOperations = normalizeOptionalTrimmedStringList(rawMetadata.policyOperations);
    const readOnlyActions = normalizeOptionalTrimmedStringList(rawMetadata.readOnlyActions);
    const metadata = {
      ...providerMetadata,
      ...(rawMetadata.optional === true ? { optional: true } : {}),
      ...(profiles.length > 0 ? { profiles } : {}),
      ...(rawMetadata.replaySafe === true ? { replaySafe: true } : {}),
      ...(rawMetadata.sideEffecting === true ? { sideEffecting: true } : {}),
      ...(rawMetadata.loading === "always" || rawMetadata.loading === "deferred"
        ? { loading: rawMetadata.loading }
        : {}),
      ...(policyOperations?.length ? { policyOperations } : {}),
      ...(readOnlyActions ? { readOnlyActions } : {}),
    } satisfies PluginManifestToolMetadata;
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  });
}

export function normalizeManifestCatalog(value: unknown): PluginManifestCatalog | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return optionalManifestFields({
    featured: typeof value.featured === "boolean" ? value.featured : undefined,
    order:
      typeof value.order === "number" && Number.isFinite(value.order) ? value.order : undefined,
    sidebar: typeof value.sidebar === "boolean" ? value.sidebar : undefined,
  });
}

export function normalizeManifestContracts(value: unknown): PluginManifestContracts | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const contracts: PluginManifestContracts = {};
  for (const key of PLUGIN_MANIFEST_CONTRACT_KEYS) {
    const entries = normalizeTrimmedStringList(value[key]);
    if (entries.length > 0) {
      contracts[key] = entries;
    }
  }
  return Object.keys(contracts).length > 0 ? contracts : undefined;
}

function isManifestConfigLiteral(value: unknown): value is PluginManifestConfigLiteral {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

export function normalizeManifestConfigContracts(
  value: unknown,
): PluginManifestConfigContracts | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const argvPaths: PluginManifestConfigArgvPath[] = [];
  const seenArgvPaths = new Set<string>();
  for (const entry of Array.isArray(value.argvPaths) ? value.argvPaths : []) {
    const record = isRecord(entry) ? entry : undefined;
    const path = normalizeOptionalString(typeof entry === "string" ? entry : record?.path);
    if (!path || (typeof entry !== "string" && record?.normalization !== "trim-drop-empty")) {
      continue;
    }
    const parts = path.split(".");
    if (
      parts.at(-1) !== "args" ||
      parts.some((part) => !part || part.trim() !== part || isBlockedObjectKey(part)) ||
      seenArgvPaths.has(path)
    ) {
      continue;
    }
    seenArgvPaths.add(path);
    argvPaths.push(typeof entry === "string" ? path : { path, normalization: "trim-drop-empty" });
  }
  const compatibilityMigrationPaths = normalizeTrimmedStringList(value.compatibilityMigrationPaths);
  const compatibilityRuntimePaths = normalizeTrimmedStringList(value.compatibilityRuntimePaths);
  const rawSecretInputs = isRecord(value.secretInputs) ? value.secretInputs : undefined;
  const dangerousFlags = normalizeManifestObjectList<PluginManifestDangerousConfigFlag>(
    value.dangerousFlags,
    (entry) => {
      const pathValue = normalizeOptionalString(entry.path) ?? "";
      return pathValue && isManifestConfigLiteral(entry.equals)
        ? { path: pathValue, equals: entry.equals }
        : undefined;
    },
  );
  const secretInputPaths = rawSecretInputs
    ? normalizeManifestObjectList<PluginManifestSecretInputPath>(rawSecretInputs.paths, (entry) => {
        const pathLocal = normalizeOptionalString(entry.path) ?? "";
        if (!pathLocal) {
          return undefined;
        }
        const expected = entry.expected === "string" ? entry.expected : undefined;
        const ownerKind =
          entry.ownerKind === "capability" || entry.ownerKind === "route"
            ? entry.ownerKind
            : undefined;
        return {
          path: pathLocal,
          ...(expected ? { expected } : {}),
          ...(ownerKind ? { ownerKind } : {}),
        };
      })
    : undefined;
  const secretInputs = secretInputPaths
    ? ({
        ...(typeof rawSecretInputs?.bundledDefaultEnabled === "boolean"
          ? { bundledDefaultEnabled: rawSecretInputs.bundledDefaultEnabled }
          : {}),
        paths: secretInputPaths,
      } satisfies PluginManifestSecretInputContracts)
    : undefined;
  const configContracts = {
    ...(argvPaths.length > 0 ? { argvPaths } : {}),
    ...(compatibilityMigrationPaths.length > 0 ? { compatibilityMigrationPaths } : {}),
    ...(compatibilityRuntimePaths.length > 0 ? { compatibilityRuntimePaths } : {}),
    ...(dangerousFlags ? { dangerousFlags } : {}),
    ...(secretInputs ? { secretInputs } : {}),
  } satisfies PluginManifestConfigContracts;
  return Object.keys(configContracts).length > 0 ? configContracts : undefined;
}

const MAX_RECIPES = 16;
const MAX_SPEC_LENGTH = 16_384;
const RECIPE_KIND = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const RECIPE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isRecipeSpec(spec: unknown): spec is PluginManifestRecipe["spec"] {
  if (!isRecord(spec)) {
    return false;
  }
  try {
    let finite = true;
    const encoded = JSON.stringify(spec, (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) {
        finite = false;
      }
      return item;
    });
    return finite && encoded.length <= MAX_SPEC_LENGTH;
  } catch {
    return false;
  }
}

export function validatePluginManifestRecipes(
  value: unknown,
): { ok: true; recipes?: PluginManifestRecipe[] } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(value) || value.length > MAX_RECIPES) {
    return { ok: false, error: `must be an array of at most ${MAX_RECIPES} entries` };
  }
  const recipes: PluginManifestRecipe[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const { kind, version, id, spec } = isRecord(entry) ? entry : {};
    if (typeof kind !== "string" || kind.length > 64 || !RECIPE_KIND.test(kind)) {
      return { ok: false, error: "kind must be a dotted lowercase name" };
    }
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      return { ok: false, error: "version must be a positive integer" };
    }
    if (typeof id !== "string" || !RECIPE_ID.test(id) || seen.has(`${kind} ${id}`)) {
      return { ok: false, error: "id must be a short lowercase id, unique within its kind" };
    }
    if (!isRecipeSpec(spec)) {
      return {
        ok: false,
        error: `spec must be an object of at most ${MAX_SPEC_LENGTH} characters with finite numbers`,
      };
    }
    seen.add(`${kind} ${id}`);
    recipes.push({ kind, version, id, spec });
  }
  return { ok: true, recipes };
}

export function optionalManifestFields<T extends object>(fields: T): T | undefined {
  omitUndefinedFields(fields);
  return Object.keys(fields).length > 0 ? fields : undefined;
}
