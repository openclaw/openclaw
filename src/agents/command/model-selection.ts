import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import {
  formatThinkingLevels,
  normalizeThinkLevel,
  type ThinkLevel,
} from "../../auto-reply/thinking.js";
import { formatThinkingLevelClampNotice } from "../../auto-reply/thinking.shared.js";
import { resolveChannelModelOverride } from "../../channels/model-overrides.js";
import { hasSessionAutoModelSelection } from "../../config/sessions/model-override-provenance.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { isValidAgentHarnessSessionStoreEntry } from "../../sessions/agent-harness-session-key.js";
import { shouldPreserveUnavailableSessionAuthProfileOverride } from "../../sessions/auth-profile-preservation.js";
import {
  applyModelOverrideToSessionEntry,
  ModelSelectionLockedError,
  isModelSelectionLocked,
  repairProviderWrappedModelOverride,
} from "../../sessions/model-overrides.js";
import {
  resolveDirectStoredModelOverride,
  resolveStoredModelOverrideCoreAsync,
} from "../../sessions/stored-model-overrides.js";
import {
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel.js";
import {
  assertAdmittedRunOperatorAuthority,
  assertOperatorModelAllowed,
} from "../admitted-run-context.js";
import {
  clearAutoFallbackPrimaryProbeSelection,
  hasLegacyAutoFallbackWithoutOrigin,
  hasSessionAutoModelFallbackProvenance,
  resolveAutoFallbackPrimaryProbe,
  resolveAgentConfig,
  resolveAgentDir,
  resolveNativeModelPrimary,
  resolveSessionAgentId,
} from "../agent-scope.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "../auth-profiles/order.js";
import { clearSessionAuthProfileOverride } from "../auth-profiles/session-override.js";
import { ensureAuthProfileStoreAsync } from "../auth-profiles/store-runtime.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { assertModelSupportsChat } from "../failover/error.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { resolveModelProviderAuthConfig } from "../model-auth-provider-route.js";
import { findModelInCatalog } from "../model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import { dedupeModelCatalogEntries } from "../model-selection-shared.js";
import {
  NO_MODEL_CONFIGURED_MESSAGE,
  resolveDefaultModelForAgent,
  resolveModelAliasFromPair,
} from "../model-selection.js";
import {
  resolveConfiguredThinkingDefault,
  resolveThinkingSelection,
} from "../model-thinking-default.js";
import { createModelVisibilityPolicy } from "../model-visibility-policy.js";
import { resolveOperatorModelDefault } from "../operator-model-policy.js";
import { waitForSelectedModelListing } from "../prepared-model-runtime.capture.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { resolveSessionRuntimeOverrideForProvider } from "../session-runtime-compat.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import {
  normalizeThinkingCatalogProviders,
  resolveEffectiveAgentRuntime,
} from "../thinking-runtime.js";
import { persistAgentSession } from "./attempt-execution.shared.js";
import {
  normalizeAgentCommandModelRef,
  normalizeExplicitOverrideInput,
  parseAgentCommandModelRef,
} from "./model-ref.js";
import { prepareCommandModelCatalog } from "./model-selection-catalog.js";
import type { AgentAttemptResult } from "./runtime-loaders.js";
import type { AgentCommandOpts, AgentRunContext } from "./types.js";

export async function prepareCommandThinking(
  context: Pick<
    EmbeddedModelSelectionParams,
    "cfg" | "sessionAgentId" | "workspaceDir" | "pluginsEnabled" | "modelManifestContext"
  >,
  ref: { provider: string; model: string; agentRuntime: string },
  options: {
    level?: ThinkLevel;
    catalog?: ModelCatalogEntry[];
    defaultProvider: string;
    defaultModel?: string;
    previous?: ReturnType<typeof prepareCandidateModelProfile>;
  },
) {
  const {
    cfg,
    sessionAgentId: agentId,
    workspaceDir,
    pluginsEnabled,
    modelManifestContext,
  } = context;
  const { provider, model, agentRuntime } = ref;
  const configuredLevel =
    options.level ?? resolveConfiguredThinkingDefault({ cfg, agentId, provider, model });
  let catalog = options.catalog;
  if (pluginsEnabled && (configuredLevel !== "off" || agentRuntime !== "openclaw")) {
    const { loadProviderScopedThinkingCatalog } = await import("../model-catalog.runtime.js");
    const observed = normalizeThinkingCatalogProviders(
      await loadProviderScopedThinkingCatalog({
        config: cfg,
        agentId,
        workspaceDir,
        ...ref,
      }),
    );
    const row = findModelInCatalog(observed, provider, model);
    if (row) {
      catalog = createModelVisibilityPolicy({
        cfg,
        agentId,
        catalog: options.previous ? observed : dedupeModelCatalogEntries([row, ...(catalog ?? [])]),
        defaultProvider: options.defaultProvider,
        defaultModel: options.defaultModel
          ? { provider: options.defaultProvider, model: options.defaultModel }
          : undefined,
        allowManifestNormalization: true,
        allowPluginNormalization: pluginsEnabled,
        ...modelManifestContext,
      }).catalog;
    }
  }
  const thinkingCatalog = catalog?.length ? catalog : undefined;
  const thinkingModel = findModelInCatalog(thinkingCatalog ?? [], provider, model);
  const preparedModelProfile = prepareCandidateModelProfile({
    provider,
    modelId: model,
    wireModelId: thinkingModel?.id,
    modelParams: thinkingModel?.params,
    runtime: agentRuntime,
    policy: resolveProviderModelProfilePolicy({ provider }),
    previous: options.previous,
  });
  return {
    ...resolveThinkingSelection({
      cfg,
      agentId,
      ...ref,
      level: configuredLevel,
      catalog: thinkingCatalog,
      preparedModelProfile,
    }),
    thinkingCatalog,
    thinkingModel,
    preparedModelProfile,
    configuredLevel,
  };
}

export function withCommandThinkingClamp(
  result: AgentAttemptResult,
  params: {
    requestedLevel?: ThinkLevel;
    candidateThinkLevel?: ThinkLevel;
    provider: string;
    model: string;
  },
): AgentAttemptResult {
  const thinking = result.meta.requestShaping?.thinking ?? params.candidateThinkLevel;
  const thinkingClamp = formatThinkingLevelClampNotice({
    requested: params.requestedLevel,
    effective: thinking,
    provider: result.meta.agentMeta?.provider ?? params.provider,
    model: result.meta.agentMeta?.model ?? params.model,
  });
  return thinkingClamp
    ? {
        ...result,
        meta: {
          ...result.meta,
          requestShaping: { ...result.meta.requestShaping, thinking, thinkingClamp },
        },
      }
    : result;
}

type EmbeddedModelSelectionParams = {
  cfg: OpenClawConfig;
  opts: AgentCommandOpts;
  sessionEntry?: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey?: string;
  sessionId: string;
  storePath: string;
  sessionAgentId: string;
  workspaceDir: string;
  pluginsEnabled: boolean;
  manifestMetadataSnapshot?: PluginMetadataSnapshot;
  modelManifestContext: ModelManifestNormalizationContext;
  configuredThinkingCatalog: ModelCatalogEntry[];
  requestedThinkLevel?: ThinkLevel;
  thinkOverride?: ThinkLevel;
  thinkOnce?: ThinkLevel;
  isSubagentLane: boolean;
  suppressVisibleSessionEffects: boolean;
  runContext: AgentRunContext;
};

export async function resolveEmbeddedModelSelection(params: EmbeddedModelSelectionParams) {
  const operatorAuthority = params.opts.operatorAuthority;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  const configuredDefaultRef = resolveDefaultModelForAgent({
    cfg: params.cfg,
    agentId: params.sessionAgentId,
    allowPluginNormalization: params.pluginsEnabled,
    ...params.modelManifestContext,
  });
  const configuredDefaultAuthProfileId = splitTrailingAuthProfile(
    resolveNativeModelPrimary(params.cfg, params.sessionAgentId) ?? "",
  ).profile;
  // No configured model leaves only session, channel, and explicit selections to run.
  const defaultProvider = configuredDefaultRef?.provider ?? DEFAULT_PROVIDER;
  const defaultModel = configuredDefaultRef?.model;
  let provider = defaultProvider;
  let model = defaultModel;
  let sessionEntry = params.sessionEntry;
  let hasStoredOverride = Boolean(
    sessionEntry?.modelOverrideSource !== "default" &&
    (sessionEntry?.modelOverride || sessionEntry?.providerOverride),
  );
  const explicitProviderOverride =
    typeof params.opts.provider === "string"
      ? normalizeExplicitOverrideInput(params.opts.provider, "provider")
      : undefined;
  const explicitModelSelection =
    typeof params.opts.model === "string"
      ? splitTrailingAuthProfile(normalizeExplicitOverrideInput(params.opts.model, "model"))
      : undefined;
  const explicitModelOverride = explicitModelSelection?.model;
  const hasExplicitRunOverride = Boolean(explicitProviderOverride || explicitModelOverride);
  if (hasExplicitRunOverride && isModelSelectionLocked(sessionEntry)) {
    throw new ModelSelectionLockedError();
  }
  if (hasExplicitRunOverride && params.opts.allowModelOverride !== true) {
    throw new Error("Model override is not authorized for this caller.");
  }

  const { visibilityPolicy, modelCatalog, loadDeferredThinkingCatalog } =
    prepareCommandModelCatalog({
      cfg: params.cfg,
      agentId: params.sessionAgentId,
      sessionEntry,
      hasExplicitRunOverride,
      metadataSnapshot: params.manifestMetadataSnapshot,
      pluginsEnabled: params.pluginsEnabled,
      workspaceDir: params.workspaceDir,
      defaultProvider,
      defaultModel,
      modelManifestContext: params.modelManifestContext,
    });

  if (
    (!hasExplicitRunOverride || !operatorAuthority?.modelPolicy) &&
    !isModelSelectionLocked(sessionEntry) &&
    sessionEntry &&
    params.sessionKey &&
    hasStoredOverride &&
    !isValidAgentHarnessSessionStoreEntry(params.sessionKey, sessionEntry) &&
    !params.suppressVisibleSessionEffects
  ) {
    // Validate legacy model-only locks on a clone so repair rejects before mutation.
    // Durable harness locks own their model metadata and bypass generic repair entirely.
    const initialEntry = sessionEntry;
    const entry = { ...sessionEntry };
    // Without a configured model there is no default to reset to; keep the user's pin.
    const resetToDefaultModel = () =>
      defaultModel !== undefined &&
      applyModelOverrideToSessionEntry({
        entry,
        selection: { provider: defaultProvider, model: defaultModel, isDefault: true },
      }).updated;
    let entryUpdated = hasLegacyAutoFallbackWithoutOrigin(entry) && resetToDefaultModel();
    const repaired = repairProviderWrappedModelOverride({
      entry,
      defaultProvider,
      defaultModel,
      // A selectable cataloged or configured route is a deliberate pick, not a lost wrapper.
      isKnownRoute: (ref) =>
        visibilityPolicy.allows(ref) &&
        Boolean(findModelInCatalog(visibilityPolicy.catalog, ref.provider, ref.model)),
    });
    entryUpdated ||= repaired.updated;
    const directOverride = resolveDirectStoredModelOverride({
      sessionEntry: entry,
      defaultProvider,
      allowPluginNormalization: params.pluginsEnabled,
      ...params.modelManifestContext,
    });
    if (directOverride) {
      const normalizedOverride = {
        provider: directOverride.provider ?? defaultProvider,
        model: directOverride.model,
      };
      if (!hasExplicitRunOverride) {
        // A capability change must fail the turn without erasing the user's pin.
        assertModelSupportsChat(
          findModelInCatalog(
            visibilityPolicy.catalog,
            normalizedOverride.provider,
            normalizedOverride.model,
          )?.inference?.chat,
          normalizedOverride,
        );
      }
      if (!hasSessionAutoModelSelection(entry) && !visibilityPolicy.allows(normalizedOverride)) {
        const updated = resetToDefaultModel();
        entryUpdated ||= updated;
      }
    }
    if (entryUpdated) {
      sessionEntry = await persistAgentSession({
        agentId: params.sessionAgentId,
        sessionStore: params.sessionStore,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        initialEntry,
        entry,
      });
      hasStoredOverride =
        sessionEntry?.modelOverrideSource !== "default" &&
        Boolean(sessionEntry?.modelOverride || sessionEntry?.providerOverride);
    }
  }

  let storedModelOverrideSource =
    hasStoredOverride && sessionEntry?.modelOverrideSource !== "default"
      ? sessionEntry?.modelOverrideSource
      : undefined;
  let hasStoredAutoFallbackProvenance =
    hasStoredOverride && hasSessionAutoModelFallbackProvenance(sessionEntry);
  const hasLegacyAutoFallbackOverrideWithoutOrigin =
    hasStoredOverride &&
    !isModelSelectionLocked(sessionEntry) &&
    hasLegacyAutoFallbackWithoutOrigin(sessionEntry);

  const effectiveStoredOverride = hasLegacyAutoFallbackOverrideWithoutOrigin
    ? null
    : await resolveStoredModelOverrideCoreAsync({
        sessionEntry,
        // A prepared command store holds only this session, so its parent's pick is read
        // on demand. A complete one-off override never consults the inherited pick.
        loadSessionEntry:
          explicitProviderOverride && explicitModelOverride
            ? undefined
            : (parentKey) => {
                const agentId = resolveSessionAgentId({
                  sessionKey: parentKey,
                  config: params.cfg,
                  fallbackAgentId: params.sessionAgentId,
                });
                return readSessionEntryReadOnlyInWorker({
                  agentId,
                  storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
                  sessionKey: parentKey,
                  readConsistency: "latest",
                });
              },
        sessionStore: params.sessionStore,
        sessionKey: params.sessionKey,
        parentSessionKey: sessionEntry?.parentSessionKey,
        defaultProvider,
        allowPluginNormalization: params.pluginsEnabled,
        ...params.modelManifestContext,
      });
  if (effectiveStoredOverride?.source === "parent") {
    storedModelOverrideSource = undefined;
    hasStoredAutoFallbackProvenance = false;
  }
  const canUseStoredOverrideFields = sessionEntry?.modelOverrideSource !== "default";
  const storedProviderOverride = hasLegacyAutoFallbackOverrideWithoutOrigin
    ? undefined
    : (effectiveStoredOverride?.provider ??
      (canUseStoredOverrideFields ? sessionEntry?.providerOverride?.trim() : undefined));
  const storedModelOverride = hasLegacyAutoFallbackOverrideWithoutOrigin
    ? undefined
    : (effectiveStoredOverride?.model ??
      (canUseStoredOverrideFields ? sessionEntry?.modelOverride?.trim() : undefined));
  const storedModelOverrideRouteResolution = effectiveStoredOverride?.routeResolution;
  const hasStoredAutomaticSelection =
    effectiveStoredOverride?.source === "session" && hasSessionAutoModelSelection(sessionEntry);
  const currentRunModelChannel = [
    params.runContext.messageChannel,
    params.opts.replyChannel,
    params.opts.channel,
  ].find((channel): channel is string => Boolean(channel && isDeliverableMessageChannel(channel)));
  const channelOverrideGroupId = currentRunModelChannel
    ? (params.runContext.groupId ?? sessionEntry?.groupId ?? params.runContext.currentChannelId)
    : (sessionEntry?.groupId ?? params.runContext.groupId ?? params.runContext.currentChannelId);
  const channelModelOverride =
    params.cfg.channels?.modelByChannel && !hasExplicitRunOverride
      ? resolveChannelModelOverride({
          cfg: params.cfg,
          channel: currentRunModelChannel ?? sessionDeliveryChannel(sessionEntry),
          groupId: channelOverrideGroupId,
          groupChatType: sessionEntry?.chatType ?? sessionDeliveryOrigin(sessionEntry)?.chatType,
          groupChannel: params.runContext.groupChannel ?? sessionEntry?.groupChannel,
          groupSubject: sessionEntry?.subject,
          parentSessionKey: sessionEntry?.parentSessionKey ?? params.sessionKey,
          directUserIds: [
            sessionDeliveryOrigin(sessionEntry)?.nativeDirectUserId,
            sessionDeliveryOrigin(sessionEntry)?.from,
            sessionDeliveryOrigin(sessionEntry)?.to,
          ],
        })
      : null;
  const normalizedChannelOverride = channelModelOverride
    ? parseAgentCommandModelRef(
        params.cfg,
        params.sessionAgentId,
        channelModelOverride.model,
        defaultProvider,
        params.modelManifestContext,
      )
    : null;
  const primaryProvider = normalizedChannelOverride?.provider ?? defaultProvider;
  const primaryModel = normalizedChannelOverride?.model ?? defaultModel;
  const hasEffectiveStoredOverride = Boolean(storedProviderOverride || storedModelOverride);
  if (normalizedChannelOverride && !hasEffectiveStoredOverride) {
    provider = normalizedChannelOverride.provider;
    model = normalizedChannelOverride.model;
  }
  // A subagent completion continues on its spawning run's model where only the agent default
  // applied. The registry answers only for a child this session spawned.
  const producingRunModel = subagentRuns.getCompletionProducingRunModel(
    params.sessionKey,
    params.opts,
  );
  if (
    producingRunModel &&
    !normalizedChannelOverride &&
    !hasEffectiveStoredOverride &&
    !isModelSelectionLocked(sessionEntry)
  ) {
    provider = producingRunModel.provider;
    model = producingRunModel.model;
  }
  if (storedModelOverride) {
    const candidateProvider = storedProviderOverride || defaultProvider;
    const storedRouteCataloged = modelCatalog.some(
      (entry) => entry.provider === candidateProvider && entry.id === storedModelOverride,
    );
    const storedAlias =
      storedModelOverrideRouteResolution === "raw" && !storedRouteCataloged
        ? resolveModelAliasFromPair({
            cfg: params.cfg,
            agentId: params.sessionAgentId,
            provider: candidateProvider,
            model: storedModelOverride,
            defaultProvider,
            aliasIndex: visibilityPolicy.selectionAliasIndex,
            allowPluginNormalization: params.pluginsEnabled,
            ...params.modelManifestContext,
          })
        : null;
    const normalizedStored = storedAlias ?? {
      provider: candidateProvider,
      model: storedModelOverride,
    };
    if (
      isModelSelectionLocked(sessionEntry) ||
      hasStoredAutomaticSelection ||
      visibilityPolicy.allows(normalizedStored)
    ) {
      provider = normalizedStored.provider;
      model = normalizedStored.model;
    }
  }
  const autoFallbackPrimaryProbe =
    !hasExplicitRunOverride &&
    !isModelSelectionLocked(sessionEntry) &&
    (!primaryModel ||
      (operatorAuthority?.modelPolicy?.allows({ provider: primaryProvider, model: primaryModel }) ??
        true))
      ? resolveAutoFallbackPrimaryProbe({
          entry: sessionEntry,
          sessionKey: params.sessionKey,
          primaryProvider,
          primaryModel,
        })
      : undefined;
  let autoFallbackPrimaryProbeSessionEntry: SessionEntry | undefined;
  if (autoFallbackPrimaryProbe && sessionEntry) {
    provider = autoFallbackPrimaryProbe.provider;
    model = autoFallbackPrimaryProbe.model;
    autoFallbackPrimaryProbeSessionEntry = { ...sessionEntry };
    clearAutoFallbackPrimaryProbeSelection(autoFallbackPrimaryProbeSessionEntry);
  }

  if (hasExplicitRunOverride) {
    const explicitModel = explicitModelOverride ?? model;
    if (explicitProviderOverride && !explicitModel) {
      throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
    }
    const explicitRef =
      explicitProviderOverride && explicitModel
        ? normalizeAgentCommandModelRef(
            params.cfg,
            explicitProviderOverride,
            explicitModel,
            params.modelManifestContext,
          )
        : explicitModelOverride
          ? parseAgentCommandModelRef(
              params.cfg,
              params.sessionAgentId,
              explicitModelOverride,
              provider,
              params.modelManifestContext,
            )
          : null;
    if (!explicitRef) {
      throw new Error("Invalid model override.");
    }
    assertOperatorModelAllowed(operatorAuthority, explicitRef);
    if (!visibilityPolicy.allows(explicitRef)) {
      const rejectedKey = `${sanitizeForLog(explicitRef.provider)}/${sanitizeForLog(explicitRef.model)}`;
      const policyPath = visibilityPolicy.allowConfigPath ?? "modelPolicy.allow";
      const repairPath = visibilityPolicy.allowRepairConfigPath;
      throw new Error(
        `Model override "${rejectedKey}" is not allowed for agent "${params.sessionAgentId}" by ${policyPath}. Add "${rejectedKey}" or "${sanitizeForLog(explicitRef.provider)}/*" to ${repairPath}, or remove/empty the list to allow any model.`,
      );
    }
    provider = explicitRef.provider;
    model = explicitRef.model;
  }
  if (!model) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  const allowedInitialSelection =
    isModelSelectionLocked(sessionEntry) ||
    (hasStoredAutomaticSelection && !hasExplicitRunOverride && !autoFallbackPrimaryProbe)
      ? { provider, model }
      : visibilityPolicy.resolveSelection({ provider, model, routeResolution: "resolved" });
  if (!allowedInitialSelection) {
    const policyPath = visibilityPolicy.allowConfigPath ?? "modelPolicy.allow";
    throw new Error(
      `Configured default model "${buildModelCatalogRef(provider, model)}" is not allowed by ${policyPath}, and no allowed model is available.`,
    );
  }
  const operatorSelection =
    hasExplicitRunOverride || isModelSelectionLocked(sessionEntry)
      ? allowedInitialSelection
      : resolveOperatorModelDefault({
          cfg: params.cfg,
          agentId: params.sessionAgentId,
          ...params.modelManifestContext,
          policy: operatorAuthority?.modelPolicy,
          model: allowedInitialSelection,
          allows: visibilityPolicy.allows,
        });
  assertOperatorModelAllowed(operatorAuthority, operatorSelection);
  if (!operatorSelection) {
    throw new Error("No model is available for this operator role and agent.");
  }
  provider = operatorSelection.provider;
  model = operatorSelection.model;
  const operatorModelOverride =
    provider !== allowedInitialSelection.provider || model !== allowedInitialSelection.model;
  const providerForAuthProfileValidation = provider;
  let sessionEntryForAttempt = autoFallbackPrimaryProbeSessionEntry ?? sessionEntry;
  const initialAgentHarnessRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
    provider,
    entry: sessionEntryForAttempt,
    cfg: params.cfg,
  });
  await ensureSelectedAgentHarnessPlugin({
    config: params.cfg,
    provider,
    modelId: model,
    agentId: params.sessionAgentId,
    sessionKey: params.sessionKey,
    agentHarnessRuntimeOverride: initialAgentHarnessRuntimeOverride,
    workspaceDir: params.workspaceDir,
    pluginRegistry: requireActivePluginRegistry(),
  });
  assertOperatorModelAllowed(operatorAuthority, { provider, model });

  const authProfileId = sessionEntryForAttempt?.authProfileOverride;
  if (sessionEntryForAttempt && authProfileId) {
    const entry = sessionEntryForAttempt;
    const authConfig = resolveModelProviderAuthConfig({
      config: params.cfg,
      provider: providerForAuthProfileValidation,
      modelId: model,
      workspaceDir: params.workspaceDir,
      metadataSnapshot: params.pluginsEnabled ? params.manifestMetadataSnapshot : { plugins: [] },
    });
    const agentDir = resolveAgentDir(params.cfg, params.sessionAgentId);
    const store = await ensureAuthProfileStoreAsync(agentDir, {
      profileId: authProfileId,
      config: params.cfg,
      allowKeychainPrompt: false,
    });
    const profile = store.profiles[authProfileId];
    const authAliasLookupParams = {
      config: authConfig,
      workspaceDir: params.workspaceDir,
      ...(params.pluginsEnabled
        ? params.manifestMetadataSnapshot
          ? { metadataSnapshot: params.manifestMetadataSnapshot }
          : {}
        : { metadataSnapshot: { plugins: [] } }),
    };
    const authProvider = params.pluginsEnabled
      ? resolveProviderIdForAuth(providerForAuthProfileValidation, authAliasLookupParams)
      : providerForAuthProfileValidation;
    const profileMatchesRuntime =
      profile &&
      isStoredCredentialCompatibleWithAuthProvider({
        cfg: authConfig,
        authAliasLookupParams,
        provider: authProvider,
        credential: profile,
      });
    const preserveUnavailableSelection = shouldPreserveUnavailableSessionAuthProfileOverride({
      store,
      recordedProvider: { provider: profile?.provider },
      cfg: authConfig,
      agentDir,
      entry,
      currentProvider: entry.providerOverride ?? defaultProvider,
      provider: providerForAuthProfileValidation,
      metadataSnapshot: params.pluginsEnabled ? params.manifestMetadataSnapshot : { plugins: [] },
    });
    if (!profileMatchesRuntime && !preserveUnavailableSelection) {
      if (hasExplicitRunOverride || autoFallbackPrimaryProbe || operatorModelOverride) {
        sessionEntryForAttempt = {
          ...entry,
          authProfileOverride: undefined,
          authProfileOverrideSource: undefined,
          authProfileOverrideCompactionCount: undefined,
        };
      } else if (params.sessionKey && !params.suppressVisibleSessionEffects) {
        const authEntry = { ...entry };
        sessionEntryForAttempt = authEntry;
        if (sessionEntry === entry) {
          sessionEntry = authEntry;
        }
        params.sessionStore[params.sessionKey] = authEntry;
        await clearSessionAuthProfileOverride({
          agentId: params.sessionAgentId,
          sessionEntry: authEntry,
          sessionStore: params.sessionStore,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
        });
      }
    }
  }

  if (explicitModelSelection?.profile) {
    sessionEntryForAttempt = {
      ...(sessionEntryForAttempt ?? { sessionId: params.sessionId, updatedAt: Date.now() }),
      authProfileOverride: explicitModelSelection.profile,
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: undefined,
    };
  }

  const configuredThinkLevel = normalizeThinkLevel(
    resolveAgentConfig(params.cfg, params.sessionAgentId)?.thinkingDefault,
  );
  const immutableThinkLevel = params.requestedThinkLevel ?? configuredThinkLevel;
  const thinkingRuntime = resolveEffectiveAgentRuntime({
    cfg: params.cfg,
    provider,
    modelId: model,
    agentId: params.sessionAgentId,
    sessionKey: params.sessionKey,
    sessionEntry: sessionEntryForAttempt,
  });
  const catalog = visibilityPolicy.catalog.length
    ? visibilityPolicy.catalog
    : params.configuredThinkingCatalog;
  const requested = params.thinkOnce ?? params.thinkOverride;
  const withPrimaryListing =
    params.pluginsEnabled && requested && requested !== "off" && thinkingRuntime === "openclaw"
      ? await waitForSelectedModelListing(provider, model, catalog, params.opts.abortSignal)
      : undefined;
  const prepare = () =>
    prepareCommandThinking(
      params,
      { provider, model, agentRuntime: thinkingRuntime },
      {
        level: immutableThinkLevel,
        catalog,
        defaultProvider,
        defaultModel,
      },
    );
  const primaryThinking = await (withPrimaryListing?.(prepare) ?? prepare());
  const { thinkingCatalog, preparedModelProfile } = primaryThinking;
  if (!primaryThinking.supported) {
    const explicitThink = Boolean(params.thinkOnce || params.thinkOverride);
    const isSubagentSpawnRun = params.isSubagentLane && isSubagentSessionKey(params.sessionKey);
    const closestOnce =
      params.opts.thinkingOnceClosest === true && params.thinkOnce && !params.thinkOverride;
    // Machine-selected preferences fall back to a supported level per candidate.
    if (
      explicitThink &&
      !isSubagentSpawnRun &&
      params.opts.normalizeThinkingLevelOverride !== true &&
      !closestOnce
    ) {
      throw new Error(
        `Thinking level "${primaryThinking.requestedLevel}" is not supported for ${provider}/${model}. Use one of: ${formatThinkingLevels(provider, model, ", ", thinkingCatalog, thinkingRuntime)}.`,
      );
    }
  }
  if (params.thinkOverride && params.sessionKey && !params.suppressVisibleSessionEffects) {
    const now = Date.now();
    const entry = params.sessionStore[params.sessionKey] ??
      sessionEntry ?? { sessionId: params.sessionId, updatedAt: now, sessionStartedAt: now };
    const next: SessionEntry = {
      ...entry,
      sessionId: params.sessionId,
      updatedAt: now,
      sessionStartedAt: entry.sessionStartedAt ?? now,
      lastInteractionAt: now,
      thinkingLevel: params.thinkOverride,
    };
    sessionEntry =
      (await persistAgentSession({
        agentId: params.sessionAgentId,
        sessionStore: params.sessionStore,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        initialEntry: entry,
        entry: next,
      })) ?? sessionEntry;
    sessionEntryForAttempt = {
      ...(sessionEntryForAttempt ?? next),
      thinkingLevel: params.thinkOverride,
    };
  }

  assertOperatorModelAllowed(operatorAuthority, { provider, model });
  // Fallback tokens must not adopt entries from a store without a nonempty session key.
  const sessionFile = params.sessionKey ?? params.sessionId;
  if (params.sessionKey && !params.suppressVisibleSessionEffects) {
    sessionEntry ??= params.sessionStore[params.sessionKey];
  }

  return {
    sessionEntry,
    provider,
    model,
    requestedRouteResolution: "resolved" as const,
    defaultProvider,
    defaultModel,
    configuredDefaultAuthProfileId,
    providerForAuthProfileValidation,
    hasExplicitRunOverride,
    storedProviderOverride,
    storedModelOverride,
    storedModelOverrideSource,
    hasStoredAutoFallbackProvenance,
    autoFallbackPrimaryProbe,
    sessionEntryForAttempt,
    thinkingCatalog,
    preparedModelProfile,
    ...(thinkingRuntime === "openclaw" ? { primaryThinking, withPrimaryListing } : {}),
    ...(loadDeferredThinkingCatalog ? { loadDeferredThinkingCatalog } : {}),
    immutableThinkLevel,
    effectiveTurnThinkLevel: primaryThinking.requestedLevel,
    sessionFile,
  };
}

export type EmbeddedModelSelection = Awaited<ReturnType<typeof resolveEmbeddedModelSelection>>;
