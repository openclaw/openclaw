import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  resolveModelAgentRuntimeMetadata,
  resolveCurrentSessionAgentRuntimeMetadata,
} from "../agents/agent-runtime-metadata.js";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { resolveCliRuntimeCanonicalProvider } from "../agents/cli-backends.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  findModelCatalogEntry,
  findModelInCatalog,
  modelSupportsInput,
} from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { normalizeCatalogRouteBaseUrl } from "../agents/model-compat-catalog.js";
import { resolveModelContextWindowProfile } from "../agents/model-context-window.js";
import {
  prepareProvisionalModelProfile,
  resolveModelProfileSelection,
} from "../agents/model-profile-selection.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import {
  findNormalizedProviderValue,
  isCliProvider,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveDefaultModelForAgent,
} from "../agents/model-selection.js";
import {
  resolveConfiguredThinkingDefaultCore,
  resolveThinkingDefaultCore,
} from "../agents/model-thinking-default-core.js";
import type { PreparedOperatorModelPolicy } from "../agents/operator-model-policy.types.js";
import { publishedModelCatalogOwnerMatchesAgent } from "../agents/prepared-model-catalog-owner.js";
import {
  concretizeAgentRuntime,
  resolveEffectiveAgentRuntime,
} from "../agents/thinking-runtime.js";
import {
  normalizeThinkLevel,
  resolveSupportedThinkingLevelFromProfile,
  resolveThinkingDefaultFromProfile,
  resolveThinkingProfile,
  type ThinkingCatalogResolver,
} from "../auto-reply/thinking.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import { materializeConfiguredProviderModelRows } from "../config/model-provider-rows.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import { resolveAgentMainSessionKey, type SessionEntry } from "../config/sessions.js";
import { projectPublicSessionEntry } from "../config/sessions/session-entry-projection.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { LEGACY_IMPLICIT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { resolveSessionCommunicationPolicy } from "../sessions/communication-policy.js";
import type { GatewayModelCatalogSnapshot } from "./server-model-catalog.types.js";
import { resolveSessionProjectedAutoRuntime } from "./session-runtime-resolution.js";
import {
  createSessionRowModelCacheKey,
  type GatewayModelThinkingFacts,
  type GatewayModelThinkingProfile,
  type SessionListRowContext,
} from "./session-utils-contracts.js";
import { resolvePatchedSessionModelRef } from "./session-utils-model-selection.js";
import {
  resolveGatewaySessionRuntimeProjection,
  resolveGatewaySessionRuntimeSelectionLocked,
} from "./session-utils-projection.js";
import type { GatewaySessionsDefaults, SessionsPatchResult } from "./session-utils.types.js";
import { selectSessionThinkingCatalogEntry } from "./sessions-patch-thinking.js";
import { projectWorkerPlacementAgentRuntime } from "./worker-environments/placement-session-runtime.js";

type ThinkingProviderPolicySource = NonNullable<
  Parameters<typeof resolveThinkingProfile>[0]["providerPolicySource"]
>;

function selectThinkingCatalogEntry(params: GatewayModelThinkingParams) {
  if (params.catalogResolver) {
    return params.catalogResolver({ provider: params.provider, model: params.model });
  }
  return params.modelCatalog
    ? (params.rowContext?.findModelCatalogEntry ?? findModelCatalogEntry)(params.modelCatalog, {
        provider: params.provider,
        modelId: params.model,
      })
    : undefined;
}

function resolveGatewaySessionThinkingLevel(
  catalogEntry: ReturnType<ThinkingCatalogResolver>,
  policySource: GatewayModelThinkingParams["providerPolicySource"],
  thinkingProfile: ReturnType<typeof resolveThinkingProfile>,
  level: NonNullable<ReturnType<typeof normalizeThinkLevel>>,
) {
  if (
    !catalogEntry ||
    (policySource !== undefined &&
      policySource !== "active-or-bundled" &&
      catalogEntry.reasoning === undefined)
  ) {
    return level;
  }
  return resolveSupportedThinkingLevelFromProfile(thinkingProfile, level);
}

type GatewayModelThinkingParams = {
  cfg: OpenClawConfig;
  agentId: string;
  withoutAgentThinkingDefault?: boolean;
  provider: string;
  model: string;
  agentRuntime?: string;
  configuredReasoning?: boolean;
  thinkingPolicyProvider?: string;
  modelCatalog?: ModelCatalogEntry[];
  catalogResolver?: ThinkingCatalogResolver;
  rowContext?: SessionListRowContext;
  sessionKey?: string;
  providerPolicySource?: ThinkingProviderPolicySource;
};

function resolveGatewayModelThinkingFacts(
  params: GatewayModelThinkingParams,
): GatewayModelThinkingFacts {
  const runtimeEntry = params.agentRuntime == null ? selectThinkingCatalogEntry(params) : undefined;
  const agentRuntime =
    params.agentRuntime ??
    resolveEffectiveAgentRuntime({
      cfg: params.cfg,
      provider: params.provider,
      modelId: params.model,
      modelApi: runtimeEntry?.api,
      modelBaseUrl: runtimeEntry?.baseUrl,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    });
  const thinkingPolicyProvider = params.thinkingPolicyProvider ?? params.provider;
  const policySource =
    typeof params.providerPolicySource === "object" ? "prepared" : params.providerPolicySource;
  const key = `${params.agentId}${params.withoutAgentThinkingDefault ? "\0inherited" : ""}\0${agentRuntime}\0${normalizeLowercaseStringOrEmpty(thinkingPolicyProvider)}\0${policySource ?? "active-or-bundled"}\0${createSessionRowModelCacheKey(
    params.provider,
    params.model,
  )}`;
  const cached = params.rowContext?.thinkingFactsByModelRef.get(key);
  if (cached) {
    return cached;
  }
  // The list path already knows the runtime. Do its model lookup only once
  // per uncached model and keep the selected route for defaults and clamping.
  const catalogEntry =
    params.agentRuntime == null ? runtimeEntry : selectThinkingCatalogEntry(params);
  const catalogResolver = catalogEntry ? () => catalogEntry : params.catalogResolver;
  let thinkingProfile: ReturnType<typeof resolveThinkingProfile>;
  let thinkingDefault: GatewayModelThinkingProfile["thinkingDefault"];
  try {
    thinkingProfile = resolveThinkingProfile({
      provider: thinkingPolicyProvider,
      model: params.model,
      catalog: params.modelCatalog,
      catalogResolver:
        thinkingPolicyProvider === params.provider ? catalogResolver : params.catalogResolver,
      agentRuntime,
      configuredReasoning: params.configuredReasoning,
      providerPolicySource: params.providerPolicySource,
    });
    if (thinkingProfile.levels.length > 0) {
      // A route donor supplies supported levels, but a named default belongs
      // to the logical provider. Keep automatic catalog reads on the prepared policy.
      const selection = resolveModelProfileSelection(params.cfg, params.agentId);
      const profileId = selection?.agent ?? selection?.defaults;
      const preparedModelProfile =
        profileId && profileId !== "auto"
          ? prepareProvisionalModelProfile({
              config: params.cfg,
              agentId: params.agentId,
              provider: params.provider,
              modelId: params.model,
              wireModelId: catalogEntry?.id,
              selectedModel: catalogEntry,
              modelParams: catalogEntry?.params,
              runtime: agentRuntime,
            })
          : undefined;
      const defaults = {
        preparedModelProfile,
        cfg: params.cfg,
        agentId: params.agentId,
        withoutAgentThinkingDefault: params.withoutAgentThinkingDefault,
        provider: params.provider,
        model: params.model,
        catalog: params.modelCatalog,
        catalogResolver,
        agentRuntime,
        providerPolicySource: params.providerPolicySource,
      };
      const defaultLevel =
        catalogEntry &&
        !preparedModelProfile &&
        thinkingPolicyProvider === params.provider &&
        (params.configuredReasoning === undefined ||
          params.configuredReasoning ===
            (catalogEntry.configuredReasoning ?? catalogEntry.reasoning))
          ? (resolveConfiguredThinkingDefaultCore(defaults) ??
            resolveThinkingDefaultFromProfile(thinkingProfile, catalogEntry))
          : resolveThinkingDefaultCore(defaults);
      const resolved = resolveGatewaySessionThinkingLevel(
        catalogEntry,
        params.providerPolicySource,
        thinkingProfile,
        defaultLevel,
      );
      thinkingDefault =
        thinkingProfile.levels.some(({ id }) => id !== "ultra") || resolved === "ultra"
          ? resolved
          : undefined;
    }
  } catch (error) {
    if (!(error instanceof PluginInstanceUnavailableError)) {
      throw error;
    }
    return resolveGatewayModelThinkingFacts({
      ...params,
      agentRuntime,
      modelCatalog: [],
      catalogResolver: undefined,
      rowContext: undefined,
      providerPolicySource: { providers: [] },
    });
  }
  const thinkingLevels = thinkingProfile.levels.map(({ id, label, fallback }) =>
    fallback ? { id, label, fallback } : { id, label },
  );
  const facts = { profile: thinkingProfile, metadata: { thinkingLevels, thinkingDefault } };
  params.rowContext?.thinkingFactsByModelRef.set(key, facts);
  return facts;
}

export function resolveGatewayModelThinkingProfile(
  params: GatewayModelThinkingParams,
): GatewayModelThinkingProfile {
  return resolveGatewayModelThinkingFacts(params).metadata;
}

type GatewaySessionThinkingProjectionParams = Parameters<
  typeof resolveGatewaySessionRuntimeProjection
>[0] & {
  modelCatalog?: ModelCatalogEntry[];
  modelCatalogRouteVariants?: readonly ModelCatalogEntry[];
  providerPolicySource?: ThinkingProviderPolicySource;
};

export function resolveGatewaySessionThinkingProjectionInternal(
  params: GatewaySessionThinkingProjectionParams,
) {
  const { acpMeta, agentRuntime, runtimeSelectionLocked, configuredRuntime, embeddedAutoRuntime } =
    resolveGatewaySessionRuntimeProjection(params);
  const logicalEntry = params.modelCatalog
    ? (params.rowContext?.findModelCatalogEntry ?? findModelCatalogEntry)(params.modelCatalog, {
        provider: params.provider,
        modelId: params.model,
      })
    : undefined;
  const thinkingRuntime = acpMeta
    ? concretizeAgentRuntime(acpMeta.backend ?? agentRuntime.id)
    : agentRuntime.source === "session"
      ? agentRuntime.id
      : !logicalEntry?.api && !normalizeOptionalString(logicalEntry?.baseUrl)
        ? configuredRuntime === "auto"
          ? (embeddedAutoRuntime ??
            params.runtimeResolution?.effective(params) ??
            resolveSessionProjectedAutoRuntime(params))
          : configuredRuntime
        : (params.runtimeResolution?.effective(params, logicalEntry, embeddedAutoRuntime) ??
          resolveEffectiveAgentRuntime({
            cfg: params.cfg,
            provider: params.provider,
            modelId: params.model,
            modelApi: logicalEntry?.api,
            modelBaseUrl: logicalEntry?.baseUrl,
            preparedAutoRuntime: embeddedAutoRuntime,
            agentScope: { kind: "prepared", agentId: params.agentId },
            sessionKey: params.sessionKey,
            sessionEntry: params.entry,
          }));
  const runtimeSelection =
    logicalEntry && params.modelCatalogRouteVariants
      ? (params.rowContext?.selectModelCatalogRuntimeEntry ?? selectModelCatalogRuntimeEntry)({
          entry: logicalEntry,
          routeVariants: params.modelCatalogRouteVariants,
          runtimeId: thinkingRuntime,
        })
      : undefined;
  const catalogEntry =
    logicalEntry && runtimeSelection
      ? selectSessionThinkingCatalogEntry(
          params.cfg,
          logicalEntry,
          thinkingRuntime,
          runtimeSelection,
        )
      : logicalEntry;
  const runtimeCatalog =
    catalogEntry && params.modelCatalogRouteVariants ? [catalogEntry] : params.modelCatalog;
  const { metadata, profile: thinkingProfile } = resolveGatewayModelThinkingFacts({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    model: params.model,
    agentRuntime: thinkingRuntime,
    configuredReasoning:
      catalogEntry !== logicalEntry
        ? (logicalEntry?.configuredReasoning ?? logicalEntry?.reasoning)
        : undefined,
    modelCatalog: runtimeCatalog,
    catalogResolver: catalogEntry ? () => catalogEntry : undefined,
    rowContext: params.rowContext,
    providerPolicySource: params.providerPolicySource,
  });
  const storedThinkingLevel = normalizeThinkLevel(params.entry?.thinkingLevel);
  const effectiveThinkingLevel = storedThinkingLevel
    ? resolveGatewaySessionThinkingLevel(
        catalogEntry,
        params.providerPolicySource,
        thinkingProfile,
        storedThinkingLevel,
      )
    : undefined;
  return {
    acpMeta,
    // Context windows still use the same runtime route as applySessionContextWindowPatch.
    catalogEntry: runtimeSelection?.entry ?? logicalEntry,
    capacityCatalogEntry: logicalEntry
      ? (params.rowContext?.selectModelCatalogRuntimeEntry ?? selectModelCatalogRuntimeEntry)({
          entry: logicalEntry,
          routeVariants: params.modelCatalogRouteVariants ?? [],
          runtimeId: thinkingRuntime,
          allowApiFallback: false,
        }).entry
      : undefined,
    capacityRuntime: thinkingRuntime,
    agentRuntime,
    runtimeSelectionLocked,
    thinkingLevel: storedThinkingLevel,
    effectiveThinkingLevel: effectiveThinkingLevel ?? metadata.thinkingDefault,
    thinkingLevels: metadata.thinkingLevels,
    thinkingOptions: metadata.thinkingLevels.map((level) => level.label),
    thinkingDefault: metadata.thinkingDefault,
  };
}

export function resolveGatewaySessionUnconfiguredRuntimeProjection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry?: SessionEntry;
  preparedAcpMeta?: SessionEntry["acp"] | null;
}) {
  const acpMeta = params.preparedAcpMeta ?? undefined;
  const agentRuntime = resolveCurrentSessionAgentRuntimeMetadata({
    cfg: params.cfg,
    agentScope: { kind: "prepared", agentId: params.agentId },
    sessionKey: params.sessionKey,
    sessionEntry: params.entry,
    acpRuntime: acpMeta != null,
    acpBackend: acpMeta?.backend,
  });
  return { acpMeta, agentRuntime };
}

export function resolveGatewaySessionUnconfiguredThinkingProjection(
  params: Parameters<typeof resolveGatewaySessionUnconfiguredRuntimeProjection>[0],
): ReturnType<typeof resolveGatewaySessionThinkingProjectionInternal> {
  const { acpMeta, agentRuntime } = resolveGatewaySessionUnconfiguredRuntimeProjection(params);
  const thinkingLevel = normalizeThinkLevel(params.entry?.thinkingLevel);
  return {
    acpMeta,
    catalogEntry: undefined,
    capacityCatalogEntry: undefined,
    capacityRuntime: agentRuntime.id,
    agentRuntime,
    runtimeSelectionLocked: resolveGatewaySessionRuntimeSelectionLocked(params.entry, acpMeta),
    thinkingLevel,
    effectiveThinkingLevel: thinkingLevel,
    thinkingLevels: [],
    thinkingOptions: [],
    thinkingDefault: undefined,
  };
}

export function getSessionDefaults(
  cfg: OpenClawConfig,
  modelCatalog?: ModelCatalogEntry[],
  options?: {
    agentId?: string;
    modelRef?: ModelRef;
    allowPluginNormalization?: boolean;
    metadataSnapshot?: PluginMetadataSnapshot | null;
    providerPolicySource?: ThinkingProviderPolicySource;
  },
): GatewaySessionsDefaults {
  const agentId = normalizeAgentId(
    options?.agentId ?? tryResolveLegacyCompatibilityAgentId(cfg) ?? LEGACY_IMPLICIT_AGENT_ID,
  );
  const manifestPlugins = options?.metadataSnapshot === null ? [] : options?.metadataSnapshot;
  const providerPolicySource =
    options?.providerPolicySource ??
    (options?.metadataSnapshot !== undefined ? "active" : undefined);
  const resolved =
    options?.modelRef ??
    (options?.agentId
      ? resolveDefaultModelForAgent({
          cfg,
          agentId,
          allowPluginNormalization: options.allowPluginNormalization,
          manifestPlugins,
        })
      : resolveConfiguredModelRef({
          cfg,
          defaultProvider: DEFAULT_PROVIDER,
          allowPluginNormalization: options?.allowPluginNormalization,
          manifestPlugins,
        }));
  if (!resolved) {
    return {
      modelProvider: null,
      model: null,
      contextTokens: null,
      communication: resolveSessionCommunicationPolicy({ config: cfg }),
    };
  }
  const displayModel = resolveSessionDisplayModelIdentityRefCached({
    cfg,
    provider: resolved.provider,
    model: resolved.model,
    metadataSnapshot: options?.metadataSnapshot,
  });
  const catalogEntry = modelCatalog
    ? findModelCatalogEntry(modelCatalog, {
        provider: resolved.provider,
        modelId: resolved.model,
      })
    : undefined;
  const contextWindowProfile = resolveModelContextWindowProfile({ catalogEntry });
  const resolvedContextTokens = resolveContextTokensForModel({
    cfg,
    provider: resolved.provider,
    model: resolved.model,
    modelContextTokens: catalogEntry?.contextTokens,
    modelContextWindow: contextWindowProfile.contextTokens,
    allowAsyncLoad: false,
    allowCacheLookup: false,
  });
  const contextTokens = contextWindowProfile.contextTokens
    ? Math.min(
        resolvedContextTokens ?? contextWindowProfile.contextTokens,
        contextWindowProfile.contextTokens,
      )
    : resolvedContextTokens;
  const sessionKey = resolveAgentMainSessionKey({ cfg, agentId });
  const agentRuntime = projectWorkerPlacementAgentRuntime(
    resolveModelAgentRuntimeMetadata({
      cfg,
      agentId,
      provider: resolved.provider,
      model: resolved.model,
      sessionKey,
      acpRuntime: false,
    }),
  );
  const thinkingProfile = resolveGatewayModelThinkingProfile({
    cfg,
    provider: resolved.provider,
    model: resolved.model,
    agentId,
    modelCatalog:
      modelCatalog ??
      (providerPolicySource !== undefined && providerPolicySource !== "active-or-bundled"
        ? []
        : undefined),
    sessionKey,
    providerPolicySource,
  });
  return {
    modelProvider: displayModel.provider ?? resolved.provider,
    model: displayModel.model ?? resolved.model,
    contextTokens: contextTokens ?? null,
    contextWindow: contextWindowProfile.contextWindow,
    contextWindows: contextWindowProfile.contextWindows,
    contextWindowDefault: contextWindowProfile.contextWindowDefault,
    agentRuntime,
    thinkingLevels: thinkingProfile.thinkingLevels,
    thinkingOptions: thinkingProfile.thinkingLevels.map((level) => level.label),
    thinkingDefault: thinkingProfile.thinkingDefault,
    communication: resolveSessionCommunicationPolicy({ config: cfg }),
  };
}

function normalizeGatewayModelCapabilityBaseUrl(value: string | undefined): string | undefined {
  return normalizeCatalogRouteBaseUrl(normalizeOptionalString(value));
}

function findConfiguredGatewayModel(
  models: ModelDefinitionConfig[] | undefined,
  provider: string,
  modelId: string,
): ModelDefinitionConfig | undefined {
  if (!models?.length) {
    return undefined;
  }
  const normalizeModelId = (id: string) => normalizeConfiguredProviderCatalogModelId(provider, id);
  const rows = materializeConfiguredProviderModelRows({ models }, normalizeModelId).models.map(
    (model) => ({ id: model.id, provider, model }),
  );
  const exact = findModelInCatalog(rows, provider, modelId);
  if (exact) {
    return exact.model;
  }
  const normalizedModelId = normalizeModelId(modelId.trim());
  return normalizedModelId && normalizedModelId !== modelId.trim()
    ? findModelInCatalog(rows, provider, normalizedModelId)?.model
    : undefined;
}

function isGatewayModelExplicitlyConfiguredTextOnly(params: {
  snapshot: GatewayModelCatalogSnapshot;
  provider?: string;
  model: string;
}): boolean {
  if (!params.provider) {
    return false;
  }
  const configuredModel = findConfiguredGatewayModel(
    findNormalizedProviderValue(
      projectConfigOntoRuntimeSourceSnapshot(params.snapshot.config).models?.providers,
      params.provider,
    )?.models,
    params.provider,
    params.model,
  );
  return configuredModel?.input !== undefined && !configuredModel.input.includes("image");
}

function resolveGatewayProviderStaticModel(params: {
  snapshot: GatewayModelCatalogSnapshot;
  agentId?: string;
  provider?: string;
  model: string;
  catalogEntry?: ModelCatalogEntry;
}): ModelCatalogEntry | undefined {
  if (
    !params.agentId ||
    !params.provider ||
    !publishedModelCatalogOwnerMatchesAgent(params.snapshot, params.agentId)
  ) {
    return undefined;
  }
  const staticEntry = findModelCatalogEntry(params.snapshot.staticEntries ?? [], {
    provider: params.provider,
    modelId: params.model,
  });
  if (!staticEntry) {
    return undefined;
  }
  if (params.catalogEntry?.api && params.catalogEntry.api !== staticEntry.api) {
    return undefined;
  }
  const catalogBaseUrl = normalizeGatewayModelCapabilityBaseUrl(params.catalogEntry?.baseUrl);
  const staticBaseUrl = normalizeGatewayModelCapabilityBaseUrl(staticEntry.baseUrl);
  if (catalogBaseUrl && catalogBaseUrl !== staticBaseUrl) {
    return undefined;
  }

  const configuredProvider = findNormalizedProviderValue(
    params.snapshot.config.models?.providers,
    params.provider,
  );
  const configuredModel = findConfiguredGatewayModel(
    configuredProvider?.models,
    params.provider,
    params.model,
  );
  const configuredApi = configuredModel?.api ?? configuredProvider?.api;
  if (configuredApi && configuredApi !== staticEntry.api) {
    return undefined;
  }
  const configuredBaseUrl = normalizeGatewayModelCapabilityBaseUrl(
    configuredModel?.baseUrl ?? configuredProvider?.baseUrl,
  );
  if (configuredBaseUrl && configuredBaseUrl !== staticBaseUrl) {
    return undefined;
  }
  return staticEntry;
}

export async function resolveGatewayModelSupportsImages(params: {
  loadGatewayModelCatalog: (params?: {
    agentId?: string;
    readOnly?: boolean;
  }) => Promise<ModelCatalogEntry[]>;
  loadGatewayModelCatalogSnapshot?: (params?: {
    agentId?: string;
    readOnly?: boolean;
  }) => Promise<GatewayModelCatalogSnapshot>;
  agentId?: string;
  provider?: string;
  model?: string;
}): Promise<boolean> {
  if (!params.model) {
    return true;
  }

  try {
    for (const readOnly of [true, false]) {
      const loadParams = {
        ...(params.agentId ? { agentId: params.agentId } : {}),
        readOnly,
      };
      const snapshot = params.loadGatewayModelCatalogSnapshot
        ? await params.loadGatewayModelCatalogSnapshot(loadParams)
        : undefined;
      const catalog = snapshot
        ? snapshot.entries
        : await params.loadGatewayModelCatalog(loadParams);
      const catalogEntry = findModelCatalogEntry(catalog, {
        provider: params.provider,
        modelId: params.model,
      });
      if (
        snapshot &&
        isGatewayModelExplicitlyConfiguredTextOnly({
          snapshot,
          provider: params.provider ?? catalogEntry?.provider,
          model: params.model,
        })
      ) {
        return false;
      }
      const staticEntry =
        snapshot && (!catalogEntry || !modelSupportsInput(catalogEntry, "image"))
          ? resolveGatewayProviderStaticModel({
              snapshot,
              agentId: params.agentId,
              provider: params.provider,
              model: params.model,
              catalogEntry,
            })
          : undefined;
      const modelEntry = staticEntry ?? catalogEntry;
      const normalizedProvider = normalizeOptionalLowercaseString(
        params.provider ?? modelEntry?.provider,
      );
      const normalizedCandidates = [
        normalizeLowercaseStringOrEmpty(params.model),
        normalizeLowercaseStringOrEmpty(modelEntry?.name),
      ].filter(Boolean);
      const claudeCliSupportsImages =
        normalizedProvider === "claude-cli" &&
        normalizedCandidates.some(
          (candidate) =>
            candidate === "opus" ||
            candidate === "sonnet" ||
            candidate === "haiku" ||
            candidate.startsWith("claude-"),
        );
      if (modelEntry) {
        if (modelSupportsInput(modelEntry, "image")) {
          return true;
        }
        if (
          normalizedProvider === "microsoft-foundry" &&
          normalizedCandidates.some(
            (candidate) =>
              candidate.startsWith("gpt-") ||
              candidate.startsWith("o1") ||
              candidate.startsWith("o3") ||
              candidate.startsWith("o4") ||
              candidate === "computer-use-preview",
          )
        ) {
          return true;
        }
      }
      if (claudeCliSupportsImages) {
        return true;
      }
      if (readOnly && !snapshot?.catalogComplete) {
        continue;
      }
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveSessionDisplayModelIdentityRefCached(params: {
  cfg: OpenClawConfig;
  provider?: string;
  model?: string;
  metadataSnapshot?: PluginMetadataSnapshot | null;
  rowContext?: SessionListRowContext;
}): { provider?: string; model?: string } {
  const ctx = params.rowContext;
  const key = ctx ? createSessionRowModelCacheKey(params.provider, params.model) : undefined;
  const cached = key === undefined ? undefined : ctx?.displayModelIdentityByKey.get(key);
  if (cached && cached.metadataSnapshot === params.metadataSnapshot) {
    return cached.identity;
  }
  const provider = normalizeOptionalString(params.provider);
  const model = normalizeOptionalString(params.model);
  let value = { provider, model };
  if (provider && model && isCliProvider(provider, params.cfg, params.metadataSnapshot)) {
    const identity = (model.includes("/")
      ? parseModelRef(model, provider, {
          allowPluginNormalization: false,
          allowManifestNormalization: false,
        })
      : null) ?? { provider, model };
    value = {
      provider:
        resolveCliRuntimeCanonicalProvider({
          runtime: identity.provider,
          config: params.cfg,
          includeSetupRegistry: true,
          metadataSnapshot: params.metadataSnapshot,
        }) ?? identity.provider,
      model: identity.model,
    };
  }
  if (ctx && key !== undefined) {
    ctx.displayModelIdentityByKey.set(key, {
      metadataSnapshot: params.metadataSnapshot,
      identity: value,
    });
  }
  return value;
}

export function projectSessionPatchResult(params: {
  operatorPolicy?: PreparedOperatorModelPolicy;
  canonicalKey: string;
  cfg: OpenClawConfig;
  entry: SessionEntry;
  preparedAcpMeta: SessionEntry["acp"] | null;
  modelCatalog?: ModelCatalogEntry[];
  modelCatalogRouteVariants?: readonly ModelCatalogEntry[];
  storePath: string;
  targetAgentId: string;
}): SessionsPatchResult {
  const agentId = resolveSessionAgentId({
    config: params.cfg,
    sessionKey: params.canonicalKey,
    agentId: params.targetAgentId,
  });
  const resolved = resolvePatchedSessionModelRef(
    params.cfg,
    params.entry,
    agentId,
    params.canonicalKey,
    params.operatorPolicy,
  );
  const entry = projectPublicSessionEntry(params.entry);
  delete entry.skillsSnapshot;
  delete entry.systemPromptReport;
  const path = resolveSqliteTargetFromSessionStorePath(params.storePath, {
    agentId: params.targetAgentId,
  }).path;
  if (!resolved) {
    return { ok: true, path, key: params.canonicalKey, entry };
  }
  const displayModel = resolveSessionDisplayModelIdentityRefCached({
    cfg: params.cfg,
    provider: resolved.provider,
    model: resolved.model,
  });
  const modelCatalog = params.modelCatalog;
  const projection = {
    cfg: params.cfg,
    agentId,
    provider: resolved.provider,
    model: resolved.model,
    sessionKey: params.canonicalKey,
    entry: params.entry,
    preparedAcpMeta: params.preparedAcpMeta,
    modelCatalog,
    modelCatalogRouteVariants: params.modelCatalogRouteVariants,
  };
  const thinking = modelCatalog
    ? resolveGatewaySessionThinkingProjectionInternal(projection)
    : undefined;
  const runtime = thinking ?? resolveGatewaySessionRuntimeProjection(projection);
  const contextWindow = thinking
    ? resolveModelContextWindowProfile({
        catalogEntry: thinking.catalogEntry,
        selected: params.entry.contextWindow,
      })
    : undefined;
  return {
    ok: true,
    path,
    key: params.canonicalKey,
    entry,
    resolved: {
      modelProvider: displayModel.provider,
      model: displayModel.model,
      agentRuntime: runtime.agentRuntime,
      runtimeSelectionLocked: runtime.runtimeSelectionLocked,
      ...(thinking && contextWindow
        ? {
            contextWindow: contextWindow.contextWindow,
            contextWindows: contextWindow.contextWindows,
            thinkingLevel: thinking.effectiveThinkingLevel,
            thinkingLevels: thinking.thinkingLevels,
          }
        : {}),
    },
  };
}
