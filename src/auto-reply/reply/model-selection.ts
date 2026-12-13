import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  assertAdmittedRunOperatorAuthority,
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import {
  hasLegacyAutoFallbackWithoutOrigin,
  hasStaleAutoFallbackOrigin,
  resolveAgentConfig,
  resolveAgentDir,
} from "../../agents/agent-scope.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "../../agents/auth-profiles/order.js";
import { clearSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { assertModelSupportsChat } from "../../agents/failover/error.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import { resolveModelProviderAuthConfig } from "../../agents/model-auth-provider-route.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import type { ModelFallbackRouteResolution } from "../../agents/model-fallback.types.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import {
  normalizeProviderId,
  normalizeModelRef,
  resolveModelRefFromString,
  type ModelAliasIndex,
  resolveModelAliasFromPair,
  resolveReasoningDefault,
  resolveThinkingDefault,
} from "../../agents/model-selection.js";
import { resolveConfiguredThinkingDefault } from "../../agents/model-thinking-default.js";
import {
  createModelVisibilityPolicy,
  type ModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import { OPENAI_PROVIDER_ID } from "../../agents/openai-routing.js";
import { resolveOperatorModelDefault } from "../../agents/operator-model-policy.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import { hasSessionAutoModelSelection } from "../../config/sessions/model-override-provenance.js";
import {
  adoptPersistedSessionSnapshot,
  sessionModelOverrideChangesApplied,
} from "../../config/sessions/session-snapshot-merge.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitOperatorTurnModel } from "../../gateway/operator-admission.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { shouldPreserveUnavailableSessionAuthProfileOverride } from "../../sessions/auth-profile-preservation.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import * as storedModelOverrides from "../../sessions/stored-model-overrides.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import type { ThinkLevel } from "../thinking.shared.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import {
  findSelectedCatalogEntry,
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
  /** Undefined when nothing configured or selected a model; only inference needs one. */
  model: string | undefined;
  requestedRouteResolution: ModelFallbackRouteResolution;
  modelPolicy: ModelVisibilityPolicy;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /** Caller-only selection; auth resolution must preserve shared session pins. */
  operatorModelOverride?: boolean;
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
    preparedModelProfile: PreparedCandidateModelProfile,
  ) => Promise<ResolvedReplyThinkingDefault>;
  hasConfiguredThinkingDefault?: boolean;
  /** Default reasoning level from model capability: "on" if model has reasoning, else "off". */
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

/** Resolve a caller-owned model/profile choice without changing session preferences. */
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
  /** Undefined when the agent has no configured model. */
  defaultModel: string | undefined;
  primaryProvider?: string;
  primaryModel?: string;
  provider: string;
  /** Undefined when nothing configured or selected a model; only inference needs one. */
  model: string | undefined;
  hasModelDirective: boolean;
  skipStoredModelOverride?: boolean;
  /** One-shot scheduled model selection never changes the stored session preference. */
  hasResolvedTurnModelOverride?: boolean;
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
  const modelSelectionLocked = sessionEntry?.modelSelectionLocked === true;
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
  const defaultModelVisibleByWildcard =
    defaultModel !== undefined &&
    visibilityPolicy.allowsByWildcard({ provider: defaultProvider, model: defaultModel });
  const configuredModelCatalog = mergePreparedConfiguredCatalog({
    configured: [...visibilityPolicy.configuredCatalog],
    prepared: params.preparedModelCatalog?.entries,
  });
  const needsModelCatalog =
    params.hasModelDirective ||
    (hasAllowlist && visibilityPolicy.hasProviderWildcards && !defaultModelVisibleByWildcard);

  let allowedModelKeys = new Set<string>();
  let allowedModelCatalog: ModelCatalog = configuredModelCatalog;
  let modelCatalog: ModelCatalog | null = null;
  // Whether the loaded catalog is a complete/live snapshot. A degraded catalog
  // (discovery threw, static/empty fallback) must not destroy a pinned override.
  let catalogAuthoritative = true;
  let resetModelOverride = false;
  // Refusing a pin for this run does not imply ownership of it or a successful persisted reset.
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
  const effectiveStoredModelOverride = resolveStoredOverride();
  const directStoredModelOverride =
    effectiveStoredModelOverride?.source === "session" ? effectiveStoredModelOverride : null;
  const primaryHarnessPolicy = resolveAgentHarnessPolicy({
    provider: primaryProvider,
    modelId: primaryModel,
    config: cfg,
    agentId: params.agentId,
    sessionKey,
  });
  const storedOverrideRef = effectiveStoredModelOverride
    ? {
        provider: effectiveStoredModelOverride.provider ?? defaultProvider,
        model: effectiveStoredModelOverride.model,
      }
    : undefined;
  const isStaleStoredOverride = (
    entry: SessionEntry | undefined,
    override: storedModelOverrides.StoredModelOverride | null,
  ) => {
    // Configured child selections carry self-origin metadata, not legacy fallback residue.
    // Require explicit stored fields; the fallback helper defaults missing fields to the origin.
    const overrideProvider = normalizeOptionalString(entry?.providerOverride);
    const overrideModel = normalizeOptionalString(entry?.modelOverride);
    const selfOriginSelection =
      Boolean(overrideProvider && overrideModel) &&
      overrideProvider === normalizeOptionalString(entry?.modelOverrideFallbackOriginProvider) &&
      overrideModel === normalizeOptionalString(entry?.modelOverrideFallbackOriginModel);
    const staleLegacyOpenAICodexAutoOverride =
      override?.source === "session" &&
      entry?.modelOverrideSource === "auto" &&
      !selfOriginSelection &&
      normalizeProviderId(override.provider ?? "") === OPENAI_PROVIDER_ID &&
      normalizeProviderId(primaryProvider) === OPENAI_PROVIDER_ID &&
      primaryHarnessPolicy.runtime === "codex" &&
      primaryModel !== undefined &&
      normalizeModelRef(OPENAI_PROVIDER_ID, override.model, runtimeModelNormalization).model ===
        normalizeModelRef(OPENAI_PROVIDER_ID, primaryModel, runtimeModelNormalization).model;
    // Reapplying the current selection must not fight an explicit override.
    const staleLegacyAutoFallbackWithoutOrigin =
      override?.source === "session" &&
      hasLegacyAutoFallbackWithoutOrigin(entry) &&
      (params.provider !== (override.provider ?? defaultProvider) ||
        params.model !== override.model);
    return (
      staleLegacyOpenAICodexAutoOverride ||
      staleLegacyAutoFallbackWithoutOrigin ||
      (override?.source === "session" &&
        !params.hasResolvedTurnModelOverride &&
        hasStaleAutoFallbackOrigin(entry, { provider: primaryProvider, model: primaryModel }))
    );
  };
  const staleDirectStoredOverride = isStaleStoredOverride(sessionEntry, directStoredModelOverride);

  if (needsModelCatalog) {
    const catalogSnapshot = await loadRuntimeCatalogSnapshot();
    modelCatalog = catalogSnapshot.entries;
    // Only an explicit false is degraded; absent means authoritative.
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
    // Scheduled payload choices are explicit, so re-admission must reject revoked models.
    const selection = { provider, model };
    if (!visibilityPolicy.allows(selection)) {
      throw new Error(
        `Scheduled model "${buildModelCatalogRef(provider, model)}" is not allowed by ${visibilityPolicy.allowRepairConfigPath}. Update the automation model or the agent's model policy.`,
      );
    }
    assertOperatorModelAllowed(operatorAuthority, selection);
  }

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
    if (
      !params.hasModelDirective &&
      !params.hasResolvedTurnModelOverride &&
      (!staleDirectStoredOverride || modelSelectionLocked)
    ) {
      // Preserve the saved selection when discovery withdraws chat support.
      assertModelSupportsChat(
        findSelectedCatalogEntry({ catalog: visibilityPolicy.catalog, ...storedOverrideRef })
          ?.inference?.chat,
        storedOverrideRef,
      );
    }
    const overrideAllowed =
      (effectiveStoredModelOverride?.source === "session" &&
        hasSessionAutoModelSelection(sessionEntry)) ||
      visibilityPolicy.allows(storedOverrideRef);
    // A degraded catalog cannot prove a pin is disallowed. Preserve it while the turn falls back
    // to primary, then re-evaluate after discovery recovers; config-proven stale pins still reset.
    const shouldResetOverride =
      (staleDirectStoredOverride || !overrideAllowed) && !modelSelectionLocked;
    const overrideTemporarilyUnavailable =
      shouldResetOverride && !staleDirectStoredOverride && !catalogAuthoritative;
    storedOverrideResetForRun = shouldResetOverride;
    if (overrideTemporarilyUnavailable) {
      resetModelOverrideRef = key;
      resetModelOverrideReason = "temporarily-unavailable";
    } else if (shouldResetOverride && effectiveStoredModelOverride?.source === "parent") {
      // The child's policy cannot clear the parent's choice.
      resetModelOverrideRef = key;
      resetModelOverrideReason = "disallowed";
    } else if (shouldResetOverride && primaryModel !== undefined) {
      const initialSessionEntry = { ...sessionEntry };
      const nextSessionEntry = { ...sessionEntry };
      const { updated } = applyModelOverrideToSessionEntry({
        entry: nextSessionEntry,
        selection: { provider: primaryProvider, model: primaryModel, isDefault: true },
        preserveAuthProfileOverride:
          staleDirectStoredOverride &&
          resolveCollapsedSessionAuthPinSource(nextSessionEntry) === "user",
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
  // Resolve refused pins from the primary, not catalog order, even when the pin must be preserved.
  // Only replace a pin-seeded selection; explicit per-run choices keep their precedence.
  if (
    (storedOverrideResetForRun || staleDirectStoredOverride) &&
    params.provider === storedOverrideRef?.provider &&
    params.model === storedOverrideRef.model
  ) {
    if (primaryModel === undefined) {
      // The refused pin was the only model; no configured primary can replace it.
      throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
    }
    provider = primaryProvider;
    model = primaryModel;
  }

  const storedOverride = resolveStoredOverride();
  // Scheduled model choices stay turn-local. Ordinary
  // turns retain stored choices except stale automatic fallback pins.
  const skipStoredOverride =
    params.skipStoredModelOverride === true ||
    params.hasResolvedTurnModelOverride === true ||
    (resetModelOverride && staleDirectStoredOverride && storedOverride?.source === "session") ||
    (!modelSelectionLocked && isStaleStoredOverride(sessionEntry, storedOverride));
  const usesStoredAutomaticSelection =
    !skipStoredOverride &&
    storedOverride?.source === "session" &&
    hasSessionAutoModelSelection(sessionEntry) &&
    !isStaleStoredOverride(sessionEntry, storedOverride);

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
    // A CLI provider names the execution route; a resume binding must not turn it into an API ref.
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

  // With no model selected, policy has nothing to admit; commands still run and inference refuses.
  const skipResolveSelection =
    params.hasModelDirective || modelSelectionLocked || usesStoredAutomaticSelection;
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
    ({ provider, model } = allowedInitialSelection);
  }
  let operatorModelOverride = false;
  if (!params.hasModelDirective && model) {
    const selection = modelSelectionLocked
      ? { provider, model }
      : resolveOperatorModelDefault({
          cfg,
          agentId: params.agentId,
          manifestPlugins: runtimeModelNormalization.manifestPlugins,
          policy: operatorAuthority?.modelPolicy,
          model: { provider, model },
          allows: visibilityPolicy.allows,
        });
    admitOperatorTurnModel(operatorAuthority, selection);
    assertOperatorModelAllowed(operatorAuthority, selection);
    operatorModelOverride = selection.provider !== provider || selection.model !== model;
    ({ provider, model } = selection);
  }

  if (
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
    // Provider aliases must preserve the same credential across native and embedded runtimes.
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
    // Prepare only the missing explicit-pin path; personal and automatic selections keep their owners.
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
      // An empty refresh cannot replace the admitted owner with a configuration-only row.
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
    // A filtered primary probe keeps its requested route while the allowed model supplies defaults.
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
    // Reply inference and its ladder must use the same runtime-scoped row.
    const row = selectedProfile ? findSelectedCatalogEntry({ ...selection, catalog }) : undefined;
    const preparedModelProfile = selectedProfile
      ? prepareCandidateModelProfile({
          provider: selection.provider,
          modelId: selection.model,
          wireModelId: row?.id,
          modelParams: row?.params,
          runtime: thinkingSelection.agentRuntime,
          policy: selectedProfile.policy,
          previous: selectedProfile,
        })
      : undefined;
    const profile = preparedModelProfile?.modelProfile.resolved;
    const profileDefaultLevel = profile?.common?.behavior?.chat?.defaults?.reasoning?.level;
    const cacheKey = JSON.stringify([
      selection.provider,
      selection.model,
      thinkingSelection.agentRuntime,
      profile?.context.providerId,
      profile?.context.canonicalModelId,
      profile?.context.wireModelId,
      profile?.context.runtime,
      preparedModelProfile?.catalogCanonicalModelId,
      profile?.profileId,
      profileDefaultLevel,
    ]);
    const level =
      defaultThinkingLevels.get(cacheKey) ??
      resolveThinkingDefault({
        ...thinkingParams,
        catalog,
        ...(row && profileDefaultLevel !== undefined ? { catalogResolver: () => row } : {}),
        preparedModelProfile,
      });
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
