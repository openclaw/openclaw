import path from "node:path";
import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import type {
  ModelCatalog,
  ModelCatalogModel,
  ModelDecisionCapabilities,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { hasHttpUrlPrefix, isHttpsUrl } from "@openclaw/net-policy/url-protocol";
import { validatePluginUiCapabilities } from "../../packages/gateway-protocol/src/plugin-ui-capabilities.js";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { normalizeTrimmedStringList } from "../../packages/normalization-core/src/string-normalization.js";
import {
  validatePluginCategories,
  validatePluginRecommendedPrompts,
} from "../../packages/plugin-package-contract/src/index.js";
import { normalizeCommandDescriptorName } from "../cli/program/command-descriptor-utils.js";
import { isRootFileMissingFailure, matchRootFileOpenFailure } from "../infra/boundary-file-read.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isRecord } from "../utils.js";
import { loadPluginControlUiDeclaration } from "./control-ui-build-manifest.js";
import { coerceDoctorSessionRouteStateOwners } from "./doctor-session-route-state-owner-types.js";
import * as capabilityNormalizers from "./manifest-capability-normalizers.js";
import { normalizeManifestCommandAliases } from "./manifest-command-aliases.js";
import { normalizeConfigGroups } from "./manifest-config-groups.js";
import * as modelProviderNormalizers from "./manifest-model-provider-normalizers.js";
import { normalizeManifestPlatforms } from "./manifest-platforms.js";
import * as setupNormalizers from "./manifest-setup-normalizers.js";
import { normalizeManifestThemes } from "./manifest-themes.js";
import type {
  PluginManifestBackupResource,
  PluginManifestDoctorContract,
} from "./manifest-types.js";
import { parsePluginCacheJson, readPluginCacheFile } from "./plugin-cache-files.js";
import type { CachedPluginManifestResult as PluginManifestLoadResult } from "./plugin-cache-files.types.js";
import { parsePluginDependencyReferences } from "./plugin-dependencies-contract.js";
import type { PluginKind } from "./plugin-kind.types.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";

export type * from "./manifest-types.js";
export * from "./package-manifest.js";
export {
  normalizeManifestActivation,
  normalizeManifestChannelCommandDefaults,
} from "./manifest-setup-normalizers.js";

export const PLUGIN_MANIFEST_FILENAME = "openclaw.plugin.json";
const MAX_PLUGIN_MANIFEST_BYTES = 256 * 1024;
const CORE_RESERVED_PLUGIN_IDS = new Set(["node-mcp", "openclaw"]);
const VALID_PLUGIN_KINDS: ReadonlySet<string> = new Set<PluginKind>(["memory", "context-engine"]);
const MANIFEST_LINK_KEYS = [
  ["homepage"],
  ["privacyPolicyUrl", "privacyPolicyURL"],
  ["termsOfServiceUrl", "termsOfServiceURL"],
] as const;

export function isCoreReservedPluginId(id: string): boolean {
  return CORE_RESERVED_PLUGIN_IDS.has(normalizePluginPolicyId(id));
}

function normalizeCatalogEntry(value: unknown) {
  return value === undefined ? undefined : (normalizeOptionalString(value) ?? "");
}

function readManifestLinks(raw: Record<string, unknown>, warnings: string[]) {
  const links: Partial<Record<(typeof MANIFEST_LINK_KEYS)[number][0], string>> = {};
  for (const keys of MANIFEST_LINK_KEYS) {
    for (const key of keys) {
      if (raw[key] === undefined) {
        continue;
      }
      const link = normalizeOptionalString(raw[key]);
      if (link && hasHttpUrlPrefix(link) && isHttpsUrl(link)) {
        links[keys[0]] = link;
        break;
      }
      warnings.push(`ignoring invalid plugin manifest ${key}: expected an absolute HTTPS URL`);
    }
  }
  return links;
}

function parsePluginKind(raw: unknown): PluginKind | PluginKind[] | undefined {
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const kinds: PluginKind[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !VALID_PLUGIN_KINDS.has(value)) {
      continue;
    }
    const kind = value as PluginKind;
    if (!kinds.includes(kind)) {
      kinds.push(kind);
    }
  }
  return kinds.length === 0 ? undefined : kinds.length === 1 ? kinds[0] : kinds;
}

function parseDoctorStateMigrationDescriptors(
  raw: unknown,
): PluginManifestDoctorContract["stateMigrations"] {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  return raw.flatMap((value) => {
    if (!isRecord(value)) {
      return [];
    }
    const id = normalizeOptionalString(value.id);
    if (!id || seen.has(id)) {
      return [];
    }
    seen.add(id);
    return [
      {
        id,
        ...(value.doctorOnly === true ? { doctorOnly: true as const } : {}),
        ...(value.phase === "after-session-repair"
          ? { phase: "after-session-repair" as const }
          : {}),
      },
    ];
  });
}

function parseManifestBackupResources(
  raw: unknown,
): { ok: true; resources?: PluginManifestBackupResource[] } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "backupResources must be an array" };
  }
  const resources = new Map<string, PluginManifestBackupResource>();
  for (const [index, entry] of raw.entries()) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some(
        (key) =>
          !["disposition", "scope", "relativePath", "databaseFamily", "profile"].includes(key),
      ) ||
      !("disposition" in entry) ||
      !("scope" in entry) ||
      !("relativePath" in entry)
    ) {
      return {
        ok: false,
        error: `backupResources[${index}] requires disposition, scope, relativePath, and optional databaseFamily or profile`,
      };
    }
    const { disposition, scope, relativePath, databaseFamily, profile } = entry;
    if (disposition !== "include" && disposition !== "regenerable") {
      return { ok: false, error: `backupResources[${index}].disposition is invalid` };
    }
    if (profile !== undefined && (profile !== "local-companion" || disposition !== "regenerable")) {
      return {
        ok: false,
        error: `backupResources[${index}].profile requires a local-companion regenerable resource`,
      };
    }
    if (scope !== "state" && scope !== "agent") {
      return { ok: false, error: `backupResources[${index}].scope is invalid` };
    }
    if (
      databaseFamily !== undefined &&
      (disposition !== "include" || scope !== "state" || databaseFamily !== "state")
    ) {
      return { ok: false, error: `backupResources[${index}].databaseFamily is invalid` };
    }
    if (
      typeof relativePath !== "string" ||
      !relativePath ||
      relativePath.includes("\\") ||
      relativePath.includes("\0") ||
      path.posix.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath) ||
      /^[A-Za-z][A-Za-z\d+.-]*:/.test(relativePath) ||
      relativePath.split("/").some((segment) => !segment || segment === "." || segment === "..")
    ) {
      return {
        ok: false,
        error: `backupResources[${index}].relativePath must be a strict relative POSIX path`,
      };
    }
    const resource: PluginManifestBackupResource = {
      disposition,
      scope,
      relativePath,
      ...(databaseFamily !== undefined ? { databaseFamily } : {}),
      ...(profile !== undefined ? { profile } : {}),
    };
    resources.set(
      `${scope}\0${relativePath}\0${disposition}\0${databaseFamily ?? ""}\0${profile ?? ""}`,
      resource,
    );
  }
  return {
    ok: true,
    resources: [...resources.entries()]
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, resource]) => resource),
  };
}

export function loadPluginManifest(
  rootDir: string,
  rejectHardlinks = true,
  rootRealPath?: string,
): PluginManifestLoadResult {
  const file = readPluginCacheFile({
    rootDir,
    relativePath: PLUGIN_MANIFEST_FILENAME,
    ...(rootRealPath !== undefined ? { rootRealPath } : {}),
    maxBytes: MAX_PLUGIN_MANIFEST_BYTES,
    rejectHardlinks,
  });
  const manifestPath = file.ok ? file.path : path.join(rootDir, PLUGIN_MANIFEST_FILENAME);
  if (!file.ok) {
    // Negative path-cache entries have no error; other read or safety failures
    // leave resource ownership unknown even when discovery can continue.
    const missing =
      (file.failure.reason === "path" && !file.failure.error) ||
      isRootFileMissingFailure(file.failure);
    return {
      ok: false,
      error: matchRootFileOpenFailure(file.failure, {
        path: () => `plugin manifest not found: ${manifestPath}`,
        fallback: (failure) => `unsafe plugin manifest path: ${manifestPath} (${failure.reason})`,
      }),
      manifestPath,
      ...(missing ? {} : { diagnosticCode: "plugin-manifest-inspection-failed" }),
    };
  }
  if (file.manifest) {
    return file.manifest;
  }
  const cacheResult = (result: PluginManifestLoadResult): PluginManifestLoadResult => {
    return (file.manifest = result);
  };
  const fail = (error: string): PluginManifestLoadResult =>
    cacheResult({ ok: false, error, manifestPath });
  const parsed = parsePluginCacheJson(file, { json5: true });
  if (!parsed.ok) {
    return fail(`failed to parse plugin manifest: ${String(parsed.error)}`);
  }
  const raw = parsed.value;
  if (!isRecord(raw)) {
    return fail("plugin manifest must be an object");
  }
  const id = normalizeOptionalString(raw.id) ?? "";
  if (!id) {
    return fail("plugin manifest requires id");
  }
  if (isCoreReservedPluginId(id)) {
    return fail(`plugin manifest id "${id}" is reserved by OpenClaw core`);
  }
  const configSchema = isRecord(raw.configSchema) ? raw.configSchema : null;
  if (!configSchema) {
    return fail("plugin manifest requires configSchema");
  }
  if (raw.memoryBackends !== undefined && typeof raw.memoryBackends !== "boolean") {
    return fail("plugin manifest memoryBackends must be a boolean");
  }
  if (raw.generationOverlap !== undefined && typeof raw.generationOverlap !== "boolean") {
    return fail("plugin manifest generationOverlap must be a boolean");
  }
  const backupResources = parseManifestBackupResources(raw.backupResources);
  if (!backupResources.ok) {
    return cacheResult({
      ok: false,
      error: `invalid plugin manifest backupResources: ${backupResources.error}`,
      manifestPath,
      diagnosticCode: "backup-resource-declaration-invalid",
    });
  }
  const categories = validatePluginCategories(raw.categories);
  if (!categories.ok) {
    return fail(`invalid plugin manifest categories: ${categories.error}`);
  }

  const kind = parsePluginKind(raw.kind);
  let contextEngineIds: string[] | undefined;
  if (raw.contextEngineIds !== undefined) {
    const kinds = Array.isArray(kind) ? kind : [kind];
    if (
      !kinds.includes("context-engine") ||
      !Array.isArray(raw.contextEngineIds) ||
      raw.contextEngineIds.length === 0 ||
      raw.contextEngineIds.some(
        (value) =>
          typeof value !== "string" ||
          !value.trim() ||
          ["legacy", "none"].includes(value.trim().toLowerCase()),
      )
    ) {
      return cacheResult({
        ok: false,
        error:
          "contextEngineIds requires context-engine kind and a nonempty array of nonreserved engine IDs",
        manifestPath,
      });
    }
    contextEngineIds = [...new Set(normalizeTrimmedStringList(raw.contextEngineIds))];
  }
  let pluginDependencies;
  try {
    pluginDependencies = parsePluginDependencyReferences(raw.pluginDependencies);
  } catch (error) {
    return cacheResult({
      ok: false,
      error: error instanceof Error ? error.message : "Invalid pluginDependencies declaration.",
      manifestPath,
    });
  }
  const requiresPlugins = [
    ...new Set([
      ...normalizeTrimmedStringList(raw.requiresPlugins),
      ...Object.keys(pluginDependencies ?? {}),
    ]),
  ];
  const enabledByDefaultOnPlatforms = normalizeManifestPlatforms(raw.enabledByDefaultOnPlatforms);
  const legacyPluginIds = normalizeTrimmedStringList(raw.legacyPluginIds);
  const autoEnableWhenConfiguredProviders = normalizeTrimmedStringList(
    raw.autoEnableWhenConfiguredProviders,
  );
  const providers = normalizeTrimmedStringList(raw.providers);
  const channels = normalizeTrimmedStringList(raw.channels);
  const contracts = capabilityNormalizers.normalizeManifestContracts(raw.contracts);
  const cliBackends = normalizeTrimmedStringList(raw.cliBackends);
  const rawDoctorContract = isRecord(raw.doctorContract) ? raw.doctorContract : undefined;
  const cliCommands = setupNormalizers.normalizeManifestCliCommands(raw.cliCommands);
  let recoveryCli: string[][] | undefined;
  if (rawDoctorContract?.recoveryCli !== undefined) {
    if (!Array.isArray(rawDoctorContract.recoveryCli)) {
      return fail("doctorContract.recoveryCli must be an array of command paths");
    }
    recoveryCli = [];
    const seen = new Set<string>();
    for (const commandPath of rawDoctorContract.recoveryCli) {
      if (
        !Array.isArray(commandPath) ||
        commandPath.length === 0 ||
        !commandPath.every(
          (segment) =>
            typeof segment === "string" && normalizeCommandDescriptorName(segment) === segment,
        ) ||
        !cliCommands?.some(({ name }) => name === commandPath[0])
      ) {
        return fail(
          "doctorContract.recoveryCli paths must use plain command names beneath a declared cliCommands root",
        );
      }
      const key = commandPath.join(" ");
      if (!seen.has(key)) {
        seen.add(key);
        recoveryCli.push(commandPath);
      }
    }
  }
  const stateMigrations = parseDoctorStateMigrationDescriptors(rawDoctorContract?.stateMigrations);
  const doctorContract = rawDoctorContract
    ? ({
        ...Object.fromEntries(
          ["configRepair", "resolveSessionStoreAgentIds", "sessionRouteStateOwners"].flatMap(
            (key) =>
              typeof rawDoctorContract[key] === "boolean" ? [[key, rawDoctorContract[key]]] : [],
          ),
        ),
        ...(stateMigrations !== undefined ? { stateMigrations } : {}),
        ...(recoveryCli !== undefined ? { recoveryCli } : {}),
      } as PluginManifestDoctorContract)
    : undefined;
  const normalizeManifestModelCatalog = (): ModelCatalog | undefined => {
    const ownedProviders = new Set([
      ...providers,
      ...cliBackends,
      ...(contracts?.decisionProviders ?? []),
    ]);
    const catalog = normalizeModelCatalog(raw.modelCatalog, { ownedProviders });
    const legacy = capabilityNormalizers.normalizeManifestDecisionModels(
      raw.decisionModels,
      contracts?.decisionProviders,
    );
    if (!legacy?.length) {
      return catalog;
    }
    const declaredModels = new Map<string, Set<string>>();
    if (isRecord(raw.modelCatalog) && isRecord(raw.modelCatalog.providers)) {
      for (const [catalogProviderId, provider] of Object.entries(raw.modelCatalog.providers)) {
        if (!isRecord(provider) || !Array.isArray(provider.models)) {
          continue;
        }
        const key = normalizeProviderId(catalogProviderId);
        const ids = declaredModels.get(key) ?? new Set<string>();
        for (const row of provider.models) {
          const modelId = isRecord(row) ? normalizeOptionalString(row.id) : undefined;
          if (modelId) {
            ids.add(modelId);
          }
        }
        declaredModels.set(key, ids);
      }
    }
    const catalogProviders = { ...catalog?.providers };
    for (const model of legacy) {
      const provider = normalizeProviderId(model.provider);
      if (!provider || isBlockedObjectKey(provider)) {
        continue;
      }
      const current = catalogProviders[provider];
      if (declaredModels.get(provider)?.has(model.id)) {
        continue;
      }
      const capabilities = model.capabilities;
      const questions: NonNullable<ModelDecisionCapabilities["questions"]> = {};
      for (const questionKind of capabilities?.questionTypes ?? []) {
        questions[questionKind] = {
          probabilities: questionKind === "boolean" ? "boolean" : "provider-defined",
          abstention: false,
          ...(questionKind === "boolean" && capabilities?.requiresBooleanCriteria !== undefined
            ? { requiresCriteria: capabilities.requiresBooleanCriteria }
            : {}),
          ...(questionKind === "choice" && capabilities?.maxChoiceAlternatives !== undefined
            ? { maxOptions: capabilities.maxChoiceAlternatives }
            : {}),
          ...(questionKind === "score" && capabilities?.maxScoreLevels !== undefined
            ? { maxOptions: capabilities.maxScoreLevels }
            : {}),
        };
      }
      const row: ModelCatalogModel = {
        id: model.id,
        name: model.name,
        inference: {
          chat: false,
          decision: {
            protocol: "decision-v1",
            input: ["text"],
            ...(capabilities
              ? {
                  questions,
                  ...(capabilities.confidence ? { confidence: capabilities.confidence } : {}),
                  limits: {
                    ...(capabilities.maxQuestions !== undefined
                      ? { maxQuestions: capabilities.maxQuestions }
                      : {}),
                    ...(capabilities.maxInputTokens !== undefined
                      ? { maxInputTokens: capabilities.maxInputTokens }
                      : {}),
                    ...(capabilities.inputTokenScope
                      ? { inputTokenScope: capabilities.inputTokenScope }
                      : {}),
                  },
                }
              : {}),
          },
        },
      };
      catalogProviders[provider] = { ...current, models: [...(current?.models ?? []), row] };
    }
    return normalizeModelCatalog({ ...catalog, providers: catalogProviders }, { ownedProviders });
  };
  let modelCatalog: ReturnType<typeof normalizeManifestModelCatalog>;
  try {
    modelCatalog = normalizeManifestModelCatalog();
  } catch {
    return cacheResult({
      ok: false,
      error: "invalid plugin manifest modelCatalog ownership metadata",
      manifestPath,
    });
  }
  const manifestBeforeDashboard = {
    id,
    configSchema,
    ...("categories" in categories ? { categories: categories.categories } : {}),
    ...(backupResources.resources !== undefined
      ? { backupResources: backupResources.resources }
      : {}),
    ...(requiresPlugins.length > 0 ? { requiresPlugins } : {}),
    ...(pluginDependencies ? { pluginDependencies } : {}),
    ...(raw.enabledByDefault === true ? { enabledByDefault: true } : {}),
    ...(raw.generationOverlap !== undefined ? { generationOverlap: raw.generationOverlap } : {}),
    ...(enabledByDefaultOnPlatforms.length > 0 ? { enabledByDefaultOnPlatforms } : {}),
    ...(legacyPluginIds.length > 0 ? { legacyPluginIds } : {}),
    ...(autoEnableWhenConfiguredProviders.length > 0 ? { autoEnableWhenConfiguredProviders } : {}),
    kind,
    ...(raw.memoryBackends === true ? { memoryBackends: true } : {}),
    ...(contextEngineIds ? { contextEngineIds } : {}),
    ...(isRecord(raw.reload) && raw.reload.turnHandover === true
      ? { reload: { turnHandover: true } }
      : {}),
    channels,
    channelAccountKeyPolicies: setupNormalizers.normalizeChannelAccountKeyPolicies(
      raw.channelAccountKeyPolicies,
      channels,
    ),
    providers,
    providerNames: capabilityNormalizers.normalizeManifestStringRecord(raw.providerNames),
    ...(raw.managesOwnAvailability === true ? { managesOwnAvailability: true } : {}),
    providerCatalogEntry: normalizeCatalogEntry(raw.providerCatalogEntry),
    capabilityCatalogEntry: normalizeCatalogEntry(raw.capabilityCatalogEntry),
    modelSupport: modelProviderNormalizers.normalizeManifestModelSupport(raw.modelSupport),
    modelCatalog,
    modelPricing: modelProviderNormalizers.normalizeManifestModelPricing(raw.modelPricing, {
      ownedProviders: new Set([...providers, ...cliBackends]),
    }),
    modelIdNormalization: modelProviderNormalizers.normalizeManifestModelIdNormalization(
      raw.modelIdNormalization,
      { ownedProviders: new Set(providers) },
    ),
    providerEndpoints: capabilityNormalizers.normalizeManifestProviderEndpoints(
      raw.providerEndpoints,
    ),
    providerRequest: modelProviderNormalizers.normalizeManifestProviderRequest(
      raw.providerRequest,
      { ownedProviders: new Set(providers) },
    ),
    secretProviderIntegrations:
      modelProviderNormalizers.normalizeManifestSecretProviderIntegrations(
        raw.secretProviderIntegrations,
      ),
    cliBackends,
    syntheticAuthRefs: normalizeTrimmedStringList(raw.syntheticAuthRefs),
    nonSecretAuthMarkers: normalizeTrimmedStringList(raw.nonSecretAuthMarkers),
    commandAliases: normalizeManifestCommandAliases(raw.commandAliases),
    cliCommands,
    providerUsageAuthEnvVars: capabilityNormalizers.normalizeStringListRecord(
      raw.providerUsageAuthEnvVars,
    ),
    providerAuthAliases: capabilityNormalizers.normalizeManifestProviderAuthAliases(
      raw.providerAuthAliases,
    ),
    providerAuthChoices: setupNormalizers.normalizeProviderAuthChoices(raw.providerAuthChoices),
    activation: setupNormalizers.normalizeManifestActivation(raw.activation),
    setup: setupNormalizers.normalizeManifestSetup(raw.setup),
    doctorContract,
    doctorHealthChecks: raw.doctorHealthChecks === true ? true : undefined,
    sessionRouteStateOwners:
      raw.sessionRouteStateOwners === undefined
        ? undefined
        : coerceDoctorSessionRouteStateOwners(raw.sessionRouteStateOwners),
    qaRunners: setupNormalizers.normalizeManifestQaRunners(raw.qaRunners),
  };
  const dashboardResult = setupNormalizers.normalizeManifestDashboard(raw.dashboard);
  if (!dashboardResult.ok) {
    return fail(`invalid plugin manifest dashboard: ${dashboardResult.error}`);
  }
  const uiCapabilities = validatePluginUiCapabilities(raw.uiCapabilities);
  const recommendedPrompts = validatePluginRecommendedPrompts(raw.recommendedPrompts);
  const recipes = capabilityNormalizers.validatePluginManifestRecipes(raw.recipes);
  const controlUiResult = loadPluginControlUiDeclaration({
    rootDir,
    controlUi: raw.controlUi,
    channels,
    pluginId: id,
    rejectHardlinks,
    rootRealPath,
  });
  if (!controlUiResult.ok) {
    return fail(`invalid plugin manifest controlUi: ${controlUiResult.error}`);
  }

  const agentSkillsDir = normalizeOptionalString(raw.agentSkillsDir);
  if (
    raw.agentSkillsDir !== undefined &&
    (!agentSkillsDir || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agentSkillsDir))
  ) {
    return fail("invalid plugin manifest agentSkillsDir: must be one folder name");
  }

  const themesResult = normalizeManifestThemes(raw.themes, id, file.contents);
  if (!themesResult.ok) {
    return fail(`invalid plugin manifest themes: ${themesResult.error}`);
  }

  const warnings: string[] = [];
  const links = readManifestLinks(raw, warnings);
  if (!uiCapabilities.ok) {
    warnings.push(`ignoring invalid plugin manifest uiCapabilities: ${uiCapabilities.error}`);
  }
  if (!recommendedPrompts.ok) {
    warnings.push(
      `ignoring invalid plugin manifest recommendedPrompts: ${recommendedPrompts.error}`,
    );
  }
  if (!recipes.ok) {
    warnings.push(`ignoring invalid plugin manifest recipes: ${recipes.error}`);
  }
  return cacheResult({
    ok: true,
    ...(warnings.length ? { warnings } : {}),
    manifest: {
      ...manifestBeforeDashboard,
      ...links,
      dashboard: dashboardResult.dashboard,
      controlUi: controlUiResult.value,
      ...(uiCapabilities.ok && uiCapabilities.capabilities !== undefined
        ? { uiCapabilities: uiCapabilities.capabilities }
        : {}),
      ...(recommendedPrompts.ok && recommendedPrompts.recommendedPrompts !== undefined
        ? { recommendedPrompts: recommendedPrompts.recommendedPrompts }
        : {}),
      ...(recipes.ok && recipes.recipes !== undefined ? { recipes: recipes.recipes } : {}),
      themes: themesResult.themes,
      mcpServers: capabilityNormalizers.normalizeManifestMcpServers(raw.mcpServers),
      skills: normalizeTrimmedStringList(raw.skills),
      ...(agentSkillsDir ? { agentSkillsDir } : {}),
      name: normalizeOptionalString(raw.name),
      description: normalizeOptionalString(raw.description),
      catalog: capabilityNormalizers.normalizeManifestCatalog(raw.catalog),
      version: normalizeOptionalString(raw.version),
      uiHints: setupNormalizers.normalizeConfigUiHints(raw.uiHints),
      configGroups: normalizeConfigGroups(raw.configGroups, configSchema),
      contracts,
      decisionModels: capabilityNormalizers.normalizeManifestDecisionModels(
        raw.decisionModels,
        contracts?.decisionProviders,
      ),
      transcriptSources: capabilityNormalizers.normalizeManifestTranscriptSources(
        raw.transcriptSources,
        contracts?.transcriptSourceProviders,
      ),
      mediaUnderstandingProviderMetadata:
        capabilityNormalizers.normalizeMediaUnderstandingProviderMetadata(
          raw.mediaUnderstandingProviderMetadata,
        ),
      imageGenerationProviderMetadata: capabilityNormalizers.normalizeCapabilityProviderMetadata(
        raw.imageGenerationProviderMetadata,
      ),
      videoGenerationProviderMetadata: capabilityNormalizers.normalizeCapabilityProviderMetadata(
        raw.videoGenerationProviderMetadata,
      ),
      musicGenerationProviderMetadata: capabilityNormalizers.normalizeCapabilityProviderMetadata(
        raw.musicGenerationProviderMetadata,
      ),
      toolMetadata: capabilityNormalizers.normalizePluginToolMetadata(raw.toolMetadata),
      configContracts: capabilityNormalizers.normalizeManifestConfigContracts(raw.configContracts),
      channelConfigs: setupNormalizers.normalizeChannelConfigs(raw.channelConfigs),
    },
    manifestPath,
  });
}
