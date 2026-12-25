import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  assertAdmittedRunOperatorAuthority,
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { resolveAgentConfig, resolveAgentDir } from "../../agents/agent-scope.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "../../agents/auth-profiles/order.js";
import { resolveSessionAuthProfilePreference } from "../../agents/auth-profiles/selection-preference.js";
import { clearSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { assertModelSupportsChat } from "../../agents/failover/error.js";
import { resolveModelProviderAuthConfig } from "../../agents/model-auth-provider-route.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import type { ModelFallbackRouteResolution } from "../../agents/model-fallback.types.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { areRuntimeModelRefsEquivalent } from "../../agents/model-runtime-aliases.js";
import {
  NO_MODEL_CONFIGURED_MESSAGE,
  resolveSessionModelFallbackAvailability,
} from "../../agents/model-selection-config.js";
import {
  normalizeProviderId,
  resolveModelRefFromString,
  type ModelAliasIndex,
  resolveModelAliasFromPair,
  resolveReasoningDefault,
} from "../../agents/model-selection.js";
import {
  prepareModelThinkingPolicy,
  resolveConfiguredThinkingDefault,
} from "../../agents/model-thinking-default.js";
import {
  createModelVisibilityPolicy,
  needsSelectionCatalog,
  type ModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import { resolveOperatorModelDefault } from "../../agents/operator-model-policy.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import {
  isStaleStoredSelection,
  resolveStoredSelection,
} from "../../agents/stored-model-decision.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import { hasSessionAutoModelSelection } from "../../config/sessions/model-override-provenance.js";
import {
  adoptPersistedSessionSnapshot,
  sessionModelOverrideChangesApplied,
} from "../../config/sessions/session-snapshot-merge.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitOperatorTurnModel } from "../../gateway/operator-admission.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { shouldPreserveUnavailableSessionAuthProfileOverride } from "../../sessions/auth-profile-preservation.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { ModelSelectionLockedError } from "../../sessions/model-selection-error.js";
import * as storedModelOverrides from "../../sessions/stored-model-overrides.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { resolveActiveFallbackModel } from "../../status/fallback-notice-state.js";
import type { ThinkLevel } from "../thinking.shared.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import {
  findSelectedCatalogEntry,
  prepareReplyThinkingProfile,
  mergePreparedConfiguredCatalog,
  resolveRuntimeNormalization,
} from "./model-runtime-normalization.js";
export {
  resolveModelDirectiveSelection,
  type ModelDirectiveSelection,
} from "./model-selection-directive.js";

type ModelCatalog = ModelCatalogEntry[];

type ThinkingDefaultSelection = {
  provider: string;
  model: string;
  agentRuntime?: string | null;
};

type ResolvedReplyThinkingDefault = {
  level: ThinkLevel;
  preparedModelProfile?: PreparedCandidateModelProfile;
  preparedThinkingCatalog?: ModelCatalog;
};

type ModelSelectionState = {
  provider: string;
  model: string | undefined;
  requestedRouteResolution: ModelFallbackRouteResolution;
  modelPolicy: ModelVisibilityPolicy;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  operatorModelOverride?: boolean;
  refreshProfileId?: string;
  refreshFallbackSelected?: boolean;
  allowedModelKeys: Set<string>;
  allowedModelCatalog: ModelCatalog;
  resetModelOverride: boolean;
  resetModelOverrideRef?: string;
  resetModelOverrideReason?: "disallowed" | "stale" | "temporarily-unavailable";
  modelPolicyConfigPath?: string;
  modelPolicyRepairConfigPath?: string;
  resolveThinkingCatalog: (
    selection?: ThinkingDefaultSelection,
  ) => Promise<ModelCatalog | undefined>;
  resolveDefaultThinkingLevel: (selection?: ThinkingDefaultSelection) => Promise<ThinkLevel>;
  resolvePreparedThinkingDefault: (
    selection: ThinkingDefaultSelection,
    preparedModelProfile?: PreparedCandidateModelProfile,
  ) => Promise<ResolvedReplyThinkingDefault>;
  hasConfiguredThinkingDefault?: boolean;
  resolveDefaultReasoningLevel: (selection?: ThinkingDefaultSelection) => Promise<"on" | "off">;
  modelContextWindow?: number;
  modelContextTokens?: number;
};

const modelCatalogRuntimeLoader = createLazyImportLoader(
  () => import("../../agents/model-catalog.runtime.js"),
);
const sessionPersistenceRuntimeLoader = createLazyImportLoader(
  () => import("./session-entry-persistence.js"),
);

export function resolveTurnModelSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  defaultProvider: string;
  aliasIndex: ModelAliasIndex;
  options?: Pick<InternalGetReplyOptions, "modelOverride">;
}) {
  const { options } = params;
  const explicitModel = normalizeOptionalString(options?.modelOverride);
  const raw = explicitModel;
  if (!raw) {
    return undefined;
  }
  const resolved = resolveModelRefFromString({
    cfg: params.cfg,
    agentId: params.agentId,
    raw,
    defaultProvider: params.defaultProvider,
    aliasIndex: params.aliasIndex,
  });
  if (!resolved) {
    if (explicitModel) {
      throw new Error(
        `Invalid model override "${explicitModel}". Use a valid provider/model or model alias.`,
      );
    }
    return undefined;
  }
  const profileId = splitTrailingAuthProfile(raw).profile;
  return {
    ref: resolved.ref,
    authProfile: profileId ? { ...resolved.ref, profileId } : undefined,
  };
}

export async function createModelSelectionState(params: {
  cfg: OpenClawConfig;
  agentId: string;
  agentCfg: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> | undefined;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  parentSessionKey?: string;
  storePath?: string;
  defaultProvider: string;
  defaultModel: string | undefined;
  primaryProvider?: string;
  primaryModel?: string;
  provider: string;
  model: string | undefined;
  hasModelDirective: boolean;
  skipStoredModelOverride?: boolean;
  hasResolvedTurnModelOverride?: boolean;
  progressRefresh?: { entry: InternalSessionEntry; hasEffectiveStoredModelOverride: boolean };
  preparedModelCatalog?: ModelCatalogSnapshot;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<ModelSelectionState> {
  const operatorAuthority = params.operatorAuthority;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  const timingEnabled = isDiagnosticFlagEnabled("ingress.timing", params.cfg);
  const startMs = timingEnabled ? Date.now() : 0;
  const logStage = (stage: string, extra?: string) => {
    if (!timingEnabled) {
      return;
    }
    const suffix = extra ? ` ${extra}` : "";
    console.log(
      `[model-selection] session=${params.sessionKey ?? "(no-session)"} stage=${stage} elapsedMs=${Date.now() - startMs}${suffix}`,
    );
  };
  const {
    cfg,
    agentCfg,
    sessionEntry,
    sessionStore,
    sessionKey,
    parentSessionKey,
    storePath,
    defaultProvider,
    defaultModel,
  } = params;
  const loadRuntimeCatalogSnapshot = async (): Promise<ModelCatalogSnapshot> =>
    params.preparedModelCatalog ??
    (await (
      await modelCatalogRuntimeLoader.load()
    ).loadPreparedModelCatalogSnapshot({
      config: cfg,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      readOnly: true,
    }));
  const runtimeModelNormalization = resolveRuntimeNormalization(cfg);

  let { provider, model } = params;
  const primaryProvider = params.primaryProvider ?? defaultProvider;
  const primaryModel = params.primaryModel ?? defaultModel;
  const refresh = params.progressRefresh?.entry;
  const agentEntry = params.agentId ? resolveAgentConfig(cfg, params.agentId) : undefined;

  const createVisibilityPolicy = (catalog: ModelCatalog) =>
    createModelVisibilityPolicy({
      cfg,
      catalog,
      defaultProvider,
      defaultModel: defaultModel ? { provider: defaultProvider, model: defaultModel } : undefined,
      agentId: params.agentId,
      ...runtimeModelNormalization,
    });
  let visibilityPolicy = createVisibilityPolicy([]);
  const hasAllowlist = !visibilityPolicy.allowAny;
  const hasConfiguredModels =
    Object.keys(agentCfg?.models ?? {}).length > 0 ||
    Object.keys(agentEntry?.models ?? {}).length > 0;
  const configuredModelCatalog = mergePreparedConfiguredCatalog({
    configured: [...visibilityPolicy.configuredCatalog],
    prepared: params.preparedModelCatalog?.entries,
  });
  const needsModelCatalog =
    params.hasModelDirective ||
    needsSelectionCatalog(
      visibilityPolicy,
      defaultModel === undefined ? undefined : { provider: defaultProvider, model: defaultModel },
    );

  let allowedModelKeys = new Set<string>();
  let allowedModelCatalog: ModelCatalog = configuredModelCatalog;
  let modelCatalog: ModelCatalog | null = null;
  let catalogAuthoritative = true;
  let resetModelOverride = false;
  let storedOverrideResetForRun = false;
  let resetModelOverrideRef: string | undefined;
  let resetModelOverrideReason: "disallowed" | "stale" | "temporarily-unavailable" | undefined;
  const resolveStoredOverride = () =>
    storedModelOverrides.resolveStoredModelOverrideCore({
      sessionEntry,
      sessionStore,
      sessionKey,
      parentSessionKey,
      defaultProvider,
      allowPluginNormalization: runtimeModelNormalization.allowPluginNormalization,
      manifestPlugins: runtimeModelNormalization.manifestPlugins,
    });
  const effectiveStoredModelOverride =
    params.progressRefresh?.hasEffectiveStoredModelOverride === false
      ? null
      : resolveStoredOverride();
  const lockStoredSelection = Boolean(refresh && effectiveStoredModelOverride);
  const modelSelectionLocked = sessionEntry?.modelSelectionLocked === true || lockStoredSelection;
  const selectionContext = {
    cfg,
    agentId: params.agentId,
    sessionKey,
    primary: { provider: primaryProvider, model: primaryModel },
    incoming: { provider: params.provider, model: params.model },
    normalization: runtimeModelNormalization,
  };
  const storedOverrideRef = effectiveStoredModelOverride
    ? {
        provider: effectiveStoredModelOverride.provider ?? defaultProvider,
        model: effectiveStoredModelOverride.model,
      }
    : undefined;
  if (needsModelCatalog) {
    const catalogSnapshot = await loadRuntimeCatalogSnapshot();
    modelCatalog = catalogSnapshot.entries;
    catalogAuthoritative = catalogSnapshot.authoritative !== false;
    logStage(
      "catalog-loaded",
      `entries=${modelCatalog.length} authoritative=${catalogAuthoritative}`,
    );
  }
  if (modelCatalog || hasAllowlist || hasConfiguredModels || configuredModelCatalog.length > 0) {
    visibilityPolicy = createVisibilityPolicy(modelCatalog ?? configuredModelCatalog);
    allowedModelCatalog = visibilityPolicy.allowedCatalog;
    allowedModelKeys = visibilityPolicy.allowedKeys;
    logStage(
      modelCatalog ? "allowlist-built" : "configured-allowlist-built",
      `allowed=${allowedModelCatalog.length} keys=${allowedModelKeys.size}`,
    );
  }

  if (params.hasResolvedTurnModelOverride && model) {
    const selection = { provider, model };
    if (!visibilityPolicy.allows(selection)) {
      throw new Error(
        `Scheduled model "${buildModelCatalogRef(provider, model)}" is not allowed by ${visibilityPolicy.allowRepairConfigPath}. Update the automation model or the agent's model policy.`,
      );
    }
    assertOperatorModelAllowed(operatorAuthority, selection);
  }

  const decision = storedOverrideRef
    ? resolveStoredSelection({
        ...selectionContext,
        visibility: visibilityPolicy,
        model: storedOverrideRef,
        entry: effectiveStoredModelOverride?.source === "session" ? sessionEntry : undefined,
        locked: modelSelectionLocked,
        authoritative: catalogAuthoritative,
      })
    : undefined;
  const staleDirectStoredOverride = decision?.stale === true;
  if (
    sessionEntry &&
    sessionStore &&
    sessionKey &&
    storedOverrideRef &&
    (effectiveStoredModelOverride?.source === "session" ||
      (!params.skipStoredModelOverride && !params.hasResolvedTurnModelOverride)) &&
    (!params.hasModelDirective || !operatorAuthority?.modelPolicy)
  ) {
    const key = buildModelCatalogRef(storedOverrideRef.provider, storedOverrideRef.model);
    if (!params.hasModelDirective && !params.hasResolvedTurnModelOverride) {
      assertModelSupportsChat(decision?.chat, storedOverrideRef);
    }
    const resetDecision = decision?.reset ?? "keep";
    const shouldResetOverride = resetDecision !== "keep";
    const overrideTemporarilyUnavailable = resetDecision === "defer";
    storedOverrideResetForRun = shouldResetOverride;
    if (overrideTemporarilyUnavailable) {
      resetModelOverrideRef = key;
      resetModelOverrideReason = "temporarily-unavailable";
    } else if (shouldResetOverride && effectiveStoredModelOverride?.source === "parent") {
      resetModelOverrideRef = key;
      resetModelOverrideReason = "disallowed";
    } else if (shouldResetOverride && primaryModel !== undefined) {
      const initialSessionEntry = { ...sessionEntry };
      const nextSessionEntry = { ...sessionEntry };
      const { updated } = applyModelOverrideToSessionEntry({
        entry: nextSessionEntry,
        selection: { provider: primaryProvider, model: primaryModel, isDefault: true },
        preserveAuthProfileOverride: staleDirectStoredOverride,
      });
      let resetApplied = updated;
      if (updated) {
        if (storePath) {
          const { persistReplySessionEntry } = await sessionPersistenceRuntimeLoader.load();
          const persistence = await persistReplySessionEntry({
            storePath,
            sessionKey,
            initialEntry: initialSessionEntry,
            entry: nextSessionEntry,
          });
          if (
            persistence.status === "lifecycle-invalidated" ||
            persistence.status === "commit-rejected"
          ) {
            throw new SessionWorkStartInvalidatedError(persistence.error);
          }
          const persistedEntry = persistence.entry;
          resetApplied = sessionModelOverrideChangesApplied({
            initial: initialSessionEntry,
            next: nextSessionEntry,
            current: persistedEntry,
          });
          adoptPersistedSessionSnapshot(sessionEntry, persistedEntry);
        } else {
          adoptPersistedSessionSnapshot(sessionEntry, nextSessionEntry);
        }
        sessionStore[sessionKey] = sessionEntry;
      }
      resetModelOverride = resetApplied;
      if (resetApplied) {
        resetModelOverrideRef = key;
        resetModelOverrideReason = staleDirectStoredOverride ? "stale" : "disallowed";
      }
    }
  }
  if (
    (storedOverrideResetForRun || staleDirectStoredOverride) &&
    params.provider === storedOverrideRef?.provider &&
    params.model === storedOverrideRef.model
  ) {
    if (primaryModel === undefined) {
      throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
    }
    provider = primaryProvider;
    model = primaryModel;
  }

  const storedOverride = refresh ? effectiveStoredModelOverride : resolveStoredOverride();
  const skipStoredOverride =
    params.skipStoredModelOverride === true ||
    params.hasResolvedTurnModelOverride === true ||
    (resetModelOverride && staleDirectStoredOverride && storedOverride?.source === "session");
  const usesStoredAutomaticSelection =
    !skipStoredOverride &&
    storedOverride?.source === "session" &&
    hasSessionAutoModelSelection(sessionEntry) &&
    !isStaleStoredSelection({
      ...selectionContext,
      entry: sessionEntry,
      model: { provider: storedOverride.provider ?? defaultProvider, model: storedOverride.model },
    });

  if (storedOverride?.model && !skipStoredOverride) {
    const storedProvider = storedOverride.provider || defaultProvider;
    const storedRouteCataloged = Boolean(
      findSelectedCatalogEntry({
        catalog: modelCatalog ?? allowedModelCatalog,
        provider: storedProvider,
        model: storedOverride.model,
      }),
    );
    const storedAlias =
      storedOverride.routeResolution === "raw" && !storedRouteCataloged
        ? resolveModelAliasFromPair({
            cfg,
            provider: storedProvider,
            model: storedOverride.model,
            defaultProvider,
            aliasIndex: visibilityPolicy.selectionAliasIndex,
            ...runtimeModelNormalization,
          })
        : null;
    const normalizedStoredOverride = storedAlias ?? {
      provider: storedProvider,
      model: storedOverride.model,
    };
    if (
      modelSelectionLocked ||
      usesStoredAutomaticSelection ||
      visibilityPolicy.allows(normalizedStoredOverride)
    ) {
      ({ provider, model } = normalizedStoredOverride);
    }
  }

  const skipResolveSelection =
    params.hasModelDirective || sessionEntry?.modelSelectionLocked || usesStoredAutomaticSelection;
  if (!skipResolveSelection && model) {
    const allowedInitialSelection = visibilityPolicy.resolveSelection({
      provider,
      model,
      routeResolution: "resolved",
    });
    if (!allowedInitialSelection) {
      const policyPath = visibilityPolicy.allowConfigPath ?? "modelPolicy.allow";
      throw new Error(
        `Configured default model "${buildModelCatalogRef(provider, model)}" is not allowed by ${policyPath}, and no allowed model is available.`,
      );
    }
    if (
      lockStoredSelection &&
      (allowedInitialSelection.provider !== provider || allowedInitialSelection.model !== model)
    ) {
      throw new ModelSelectionLockedError("Selected model unavailable for progress refresh.");
    }
    ({ provider, model } = allowedInitialSelection);
  }
  let operatorModelOverride = false;
  const operatorDefault = (modelId: string) =>
    resolveOperatorModelDefault({
      cfg,
      agentId: params.agentId,
      manifestPlugins: runtimeModelNormalization.manifestPlugins,
      policy: operatorAuthority?.modelPolicy,
      model: { provider, model: modelId },
      allows: visibilityPolicy.allows,
    });
  let refreshProfileId: string | undefined;
  let refreshFallbackSelected = false;
  if (refresh && model) {
    const { agentId } = params;
    const lastStart =
      refresh.fallbackNotice?.selectedModel ??
      (refresh.modelProvider &&
        refresh.model &&
        buildModelCatalogRef(refresh.modelProvider, refresh.model));
    const role = !sessionEntry?.modelSelectionLocked && operatorDefault(model);
    if (
      role &&
      lastStart &&
      (role.provider !== provider || role.model !== model) &&
      areRuntimeModelRefsEquivalent(buildModelCatalogRef(role.provider, role.model), lastStart, {
        config: cfg,
      })
    ) {
      ({ provider, model } = role);
      operatorModelOverride = true;
    }
    const origin = { provider, model };
    const policy = resolveSessionModelFallbackAvailability(
      cfg,
      agentId,
      sessionKey,
      refresh,
      origin,
      "chat",
    );
    const { planSessionModelFallback } = await import("../../agents/model-fallback-plan.js");
    const { candidates, stickyFallback } = planSessionModelFallback({
      cfg,
      agentId,
      sessionKey,
      sessionId: refresh.sessionId,
      ...origin,
      requestedRouteResolution: "resolved",
      fallbacksOverride: policy.kind === "active" ? policy.models : [],
    });
    let route = stickyFallback?.attempts.length ? candidates[0] : undefined;
    if (!route) {
      const active = resolveActiveFallbackModel({
        selectedProvider: provider,
        selectedModel: model,
        entry: refresh,
        config: cfg,
      });
      if (active) {
        const backups = candidates.filter((c) => c.routeOrigin === "configured-fallback");
        const reported = buildModelCatalogRef(active.provider, active.model);
        route =
          backups.find((c) => c.provider === active.provider && c.model === active.model) ??
          backups.find((c) =>
            areRuntimeModelRefsEquivalent(buildModelCatalogRef(c.provider, c.model), reported, {
              config: cfg,
            }),
          );
      }
    }
    if (route) {
      refreshFallbackSelected = true;
      const pin = resolveSessionAuthProfilePreference({ cfg, agentId, provider, modelId: model });
      refreshProfileId =
        pin &&
        resolveProviderIdForAuth(provider, { config: cfg }) ===
          resolveProviderIdForAuth(route.provider, { config: cfg })
          ? pin.profileId
          : route.configuredFallbackProfileId;
      ({ provider, model } = route);
    }
  }

  if (model && (refresh || !params.hasModelDirective)) {
    const selection =
      refresh || modelSelectionLocked ? { provider, model } : operatorDefault(model);
    admitOperatorTurnModel(operatorAuthority, selection);
    assertOperatorModelAllowed(operatorAuthority, selection);
    operatorModelOverride ||= selection.provider !== provider || selection.model !== model;
    ({ provider, model } = selection);
  }

  if (
    !refresh &&
    !params.skipStoredModelOverride &&
    !params.hasResolvedTurnModelOverride &&
    !operatorModelOverride &&
    sessionEntry &&
    sessionStore &&
    sessionKey &&
    sessionEntry.authProfileOverride
  ) {
    const { ensureAuthProfileStoreAsync, prepareAuthProfileProvider } =
      await import("../../agents/auth-profiles.runtime.js");
    const selection = { ...sessionEntry };
    const authProfileId = sessionEntry.authProfileOverride;
    const store = await ensureAuthProfileStoreAsync(
      params.agentId ? resolveAgentDir(cfg, params.agentId) : undefined,
      {
        allowKeychainPrompt: false,
        profileId: authProfileId,
      },
    );
    logStage("auth-profile-store-loaded", `profiles=${Object.keys(store.profiles).length}`);
    const profile = store.profiles[authProfileId];
    const authConfig = resolveModelProviderAuthConfig({ config: cfg, provider, modelId: model });
    const overrideStillEligible =
      profile != null &&
      isStoredCredentialCompatibleWithAuthProvider({
        cfg: authConfig,
        provider: normalizeProviderId(provider),
        credential: profile,
      });
    const assertSelectionCurrent = () => {
      if (
        sessionStore[sessionKey] !== sessionEntry ||
        sessionEntry.sessionId !== selection.sessionId ||
        sessionEntry.authProfileOverride !== selection.authProfileOverride ||
        sessionEntry.authProfileOverrideSource !== selection.authProfileOverrideSource ||
        sessionEntry.authProfileOverrideCompactionCount !==
          selection.authProfileOverrideCompactionCount ||
        sessionEntry.providerOverride !== selection.providerOverride ||
        sessionEntry.modelOverride !== selection.modelOverride
      ) {
        throw new SessionWorkStartInvalidatedError(
          "Session account selection changed while preparing authentication. Retry.",
        );
      }
    };
    const missingPersonalProfile =
      !profile && isUserModelAuthProfileId(sessionEntry.authProfileOverride);
    const recordedProvider =
      !profile &&
      !missingPersonalProfile &&
      resolveCollapsedSessionAuthPinSource(sessionEntry) === "user"
        ? await prepareAuthProfileProvider({
            agentDir: resolveAgentDir(cfg, params.agentId),
            profileId: sessionEntry.authProfileOverride,
          })
        : undefined;
    assertSelectionCurrent();
    const preserveUnavailableSelection =
      missingPersonalProfile ||
      shouldPreserveUnavailableSessionAuthProfileOverride({
        store,
        cfg: authConfig,
        agentDir: resolveAgentDir(cfg, params.agentId),
        entry: sessionEntry,
        currentProvider: sessionEntry.providerOverride ?? defaultProvider,
        provider,
        recordedProvider,
      });
    if (!overrideStillEligible && !preserveUnavailableSelection) {
      await clearSessionAuthProfileOverride({
        agentId: params.agentId,
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        assertCommitAllowed: assertSelectionCurrent,
        expectedSnapshot: selection,
      });
    }
  }

  const resolveThinkingSelection = (selection: ThinkingDefaultSelection) => {
    const selected = findSelectedCatalogEntry({ ...selection, catalog: visibilityPolicy.catalog });
    return {
      ...selection,
      agentRuntime:
        selection.agentRuntime ??
        resolveEffectiveAgentRuntime({
          cfg,
          provider: selection.provider,
          modelId: selection.model,
          modelApi: selected?.api,
          modelBaseUrl: selected?.baseUrl,
          agentId: params.agentId,
          sessionKey,
          sessionEntry,
        }),
    };
  };
  const currentSelection = model ? { provider, model } : undefined;
  const thinkingCatalogs = new Map<string, ModelCatalog>();
  const resolveThinkingCatalog = async (
    selection: ThinkingDefaultSelection | undefined = currentSelection,
  ) => {
    if (!selection) {
      return undefined;
    }
    const { agentRuntime } = resolveThinkingSelection(selection);
    const key = JSON.stringify([selection.provider, selection.model, agentRuntime]);
    let catalog = thinkingCatalogs.get(key);
    if (!catalog) {
      catalog = visibilityPolicy.catalog;
      const { loadProviderScopedThinkingCatalog } = await modelCatalogRuntimeLoader.load();
      const preparedCatalog = await loadProviderScopedThinkingCatalog({
        config: cfg,
        agentId: params.agentId,
        provider: selection.provider,
        model: selection.model,
        agentRuntime,
      });
      if (findSelectedCatalogEntry({ catalog: preparedCatalog, ...selection })) {
        catalog = createVisibilityPolicy(preparedCatalog).catalog;
      }
      thinkingCatalogs.set(key, catalog);
    }
    return catalog.length > 0 ? catalog : undefined;
  };

  const defaultThinkingLevels = new Map<string, ThinkLevel>();
  const resolveThinkingDefaultSelection = async (
    selection: ThinkingDefaultSelection,
    previous?: PreparedCandidateModelProfile,
  ): Promise<ResolvedReplyThinkingDefault> => {
    const previousContext = previous?.modelProfile.resolved.context;
    const selectedProfile =
      previousContext?.providerId === selection.provider &&
      previousContext.canonicalModelId === selection.model
        ? previous
        : undefined;
    const thinkingSelection = resolveThinkingSelection(selection);
    const thinkingParams = { cfg, agentId: params.agentId, ...thinkingSelection };
    const configured = resolveConfiguredThinkingDefault(thinkingParams);
    if (configured !== undefined) {
      return { level: configured, preparedModelProfile: selectedProfile };
    }
    const catalog = await resolveThinkingCatalog(thinkingSelection);
    const row = findSelectedCatalogEntry({ ...selection, catalog });
    const preparedModelProfile = prepareReplyThinkingProfile({
      ...thinkingParams,
      sessionEntry,
      row,
      previous: selectedProfile,
    });
    const profile = preparedModelProfile?.modelProfile.resolved;
    const profileDefaultLevel = profile?.common?.behavior?.chat?.defaults?.reasoning?.level;
    const cacheKey = JSON.stringify([
      selection.provider,
      selection.model,
      thinkingSelection.agentRuntime,
      profile?.context.providerId,
      profile?.context.canonicalModelId,
      profile?.context.wireModelId,
      profile?.context.modelSizeClass,
      profile?.context.runtime,
      preparedModelProfile?.catalogCanonicalModelId,
      profile?.profileId,
      profileDefaultLevel,
    ]);
    const level =
      defaultThinkingLevels.get(cacheKey) ??
      prepareModelThinkingPolicy({
        ...thinkingParams,
        catalog,
        ...(row && profileDefaultLevel !== undefined ? { catalogResolver: () => row } : {}),
        preparedModelProfile,
      }).select().requestedLevel;
    defaultThinkingLevels.set(cacheKey, level);
    return {
      level,
      preparedModelProfile,
      preparedThinkingCatalog: preparedModelProfile ? catalog : undefined,
    };
  };

  const resolveDefaultThinkingLevel = async (
    selection: ThinkingDefaultSelection | undefined = currentSelection,
  ): Promise<ThinkLevel> =>
    selection ? (await resolveThinkingDefaultSelection(selection)).level : "off";

  const hasConfiguredThinkingDefault =
    currentSelection !== undefined &&
    resolveConfiguredThinkingDefault({ cfg, agentId: params.agentId, ...currentSelection }) !==
      undefined;

  const resolveDefaultReasoningLevel = async (
    selection: ThinkingDefaultSelection | undefined = currentSelection,
  ): Promise<"on" | "off"> =>
    selection
      ? resolveReasoningDefault({
          provider: selection.provider,
          model: selection.model,
          catalog: await resolveThinkingCatalog(selection),
        })
      : "off";
  const selectedCatalogEntry =
    currentSelection &&
    findSelectedCatalogEntry({ catalog: visibilityPolicy.catalog, ...currentSelection });
  return {
    provider,
    model,
    ...(refreshFallbackSelected ? { refreshFallbackSelected, refreshProfileId } : {}),
    requestedRouteResolution: "resolved",
    modelPolicy: visibilityPolicy,
    ...(operatorAuthority ? { operatorAuthority } : {}),
    ...(operatorModelOverride ? { operatorModelOverride } : {}),
    allowedModelKeys,
    allowedModelCatalog,
    resetModelOverride,
    resetModelOverrideRef,
    resetModelOverrideReason,
    modelPolicyConfigPath: visibilityPolicy.allowConfigPath ?? undefined,
    modelPolicyRepairConfigPath: visibilityPolicy.allowRepairConfigPath,
    resolveThinkingCatalog,
    resolveDefaultThinkingLevel,
    resolvePreparedThinkingDefault: resolveThinkingDefaultSelection,
    hasConfiguredThinkingDefault,
    resolveDefaultReasoningLevel,
    modelContextWindow: selectedCatalogEntry?.contextWindow,
    modelContextTokens: selectedCatalogEntry?.contextTokens,
  };
}
