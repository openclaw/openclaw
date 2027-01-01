import { randomUUID } from "node:crypto";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { resolveAgentEffectiveModelPrimary } from "../agents/agent-scope.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { resolveContextWindowInfo } from "../agents/context-window-guard.js";
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_PROVIDER } from "../agents/defaults.js";
import { findModelByNativeAlias, findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { loadManifestModelCatalog } from "../agents/model-catalog.js";
import { modelTransportRoutesPhysicallyMatch } from "../agents/model-compat-catalog.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import { type ModelRef, parseModelRef } from "../agents/model-selection.js";
import { readModelServingContextWindow } from "../agents/model-serving-context.js";
import {
  createModelVisibilityPolicy,
  RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
} from "../agents/model-visibility-policy.js";
import { loadSelectedProviderAccountCatalog } from "../agents/models-config.providers.catalog-context.js";
import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import { selectProbeModel } from "../commands/models/list.probe.models.js";
import { ensureModelSelectionRuntimePlugins } from "../commands/runtime-plugin-install.js";
import { normalizeAgentModelRefForConfig } from "../config/model-input.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { projectSetupConfigChanges } from "../config/source-value-projection.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveUtilityModelSeparationError } from "../config/utility-model-separation-migration.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  applyProviderPluginAuthMethodResultConfig,
  prepareAuthChoiceLoadedPluginProvider,
} from "../plugins/provider-auth-choice.js";
import {
  type ProviderAuthChoiceMetadata,
  resolveManifestProviderAuthChoice,
  resolveManifestProviderAuthChoices,
} from "../plugins/provider-auth-choices.js";
import { readProviderAuthFailure } from "../plugins/provider-auth-failure.js";
import { runProviderPluginAuthMethodUnpersisted } from "../plugins/provider-auth-method.js";
import { persistProviderAuthProfilesAfterLogin } from "../plugins/provider-auth-persistence.js";
import { capturedServingLimits } from "../plugins/provider-catalog-expiry.js";
import {
  type ProviderCatalogOutcome,
  readListedModelIds,
} from "../plugins/provider-catalog-outcome.js";
import { resolveProviderInstallCatalogEntry } from "../plugins/provider-install-catalog.js";
import type { ProviderAuthResult, ProviderPlugin } from "../plugins/types.js";
import { WizardCancelledError, WizardNavigationError } from "../wizard/prompts.js";
import { createQuickstartNotePrompter } from "./setup-apply.js";
import {
  FREE_SETUP_CHOICE_KEY,
  findSetupCredentialChoice,
  supportsSetupManualSecret,
  supportsSetupTextInference,
} from "./setup-inference-auth-options.js";
import {
  type SaveSetupCredentialParams,
  type StagedCandidate,
  type StageContext,
  type StageFailure,
  parseInferenceRef,
  resolveSetupContextShortfall,
  resolveSetupModel,
  validateSetupModelTarget,
  SetupInferenceCancelledError,
  throwIfSetupInferenceCancelled,
  waitForProviderAuth,
} from "./setup-inference-core.js";
import { withPreparedSetupCredentialAccess } from "./setup-inference-credential-access.js";
import { prepareCustomSetupCredentials } from "./setup-inference-custom.js";
import {
  mergeSavedSetupInferenceConfig,
  prepareSetupModelRuntime,
  projectSetupInferenceConfig,
  withCodexHomeScope,
} from "./setup-model-selection.js";
import {
  withSetupProviderAuthMethod,
  type SetupProviderAuthMethod,
} from "./setup-provider-method.js";

async function loadGatewayProviderAuthNodes(surface: "cli" | "gateway") {
  return surface === "gateway"
    ? (await import("../gateway/server-plugins.js")).createProviderAuthNodes()
    : undefined;
}

function assertUtilitySeparation(ctx: StageContext, modelTarget: "utility" | undefined): void {
  if (modelTarget !== "utility") {
    return;
  }
  const error = resolveUtilityModelSeparationError(ctx.cfg);
  if (error) {
    throw new Error(error);
  }
}

export function selectSetupCredential(
  profiles: ProviderAuthResult["profiles"],
  modelRef: string,
  config: OpenClawConfig,
) {
  const provider = resolveProviderIdForAuth(parseInferenceRef(modelRef).provider, { config });
  return profiles.find(
    (profile) =>
      resolveProviderIdForAuth(profile.credential.provider, { config, storedCredential: true }) ===
      provider,
  );
}

export async function isSetupCredentialReplacement(params: {
  agentId?: string;
  provider: string;
  baseConfig: OpenClawConfig;
  agentDir: string;
}): Promise<boolean> {
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  const provider = resolveProviderIdForAuth(params.provider, {
    config: params.baseConfig,
    storedCredential: true,
  });
  return (
    Object.values(store.profiles).some(
      (credential) =>
        !credential.setup &&
        resolveProviderIdForAuth(credential.provider, {
          config: params.baseConfig,
          storedCredential: true,
        }) === provider,
    ) ||
    Boolean(params.baseConfig.models?.providers?.[provider]?.apiKey) ||
    parseInferenceRef(
      resolveAgentEffectiveModelPrimary(
        params.baseConfig,
        params.agentId ?? resolveAmbientOwnerAgentId(params.baseConfig),
      ) ?? "",
    ).provider === provider
  );
}

export async function saveSetupCredential(
  params: SaveSetupCredentialParams,
): Promise<{ profile: ProviderAuthResult["profiles"][number]; config: OpenClawConfig }> {
  const agentId = params.agentId ?? resolveAmbientOwnerAgentId(params.baseConfig);
  const replacement = await isSetupCredentialReplacement({
    ...params,
    agentId,
    provider: params.profile.credential.provider,
  });
  const candidate = {
    ...params.profile,
    profileId: `${normalizeProviderId(params.profile.credential.provider)}:setup-${randomUUID()}`,
    credential: { ...params.profile.credential },
  };
  const prepared = applyProviderPluginAuthMethodResultConfig({
    config: params.config,
    result: { profiles: [candidate] },
  });
  const retryConfig = projectSetupInferenceConfig({
    base: {},
    prepared: params.sourceConfig
      ? projectSetupConfigChanges(params.sourceConfig, params.baseConfig, prepared)
      : prepared,
    modelRef: params.modelRef,
    agentId,
    profileId: candidate.profileId,
    credential: candidate.credential,
    pluginId: params.pluginId,
    agentRuntimeId: params.agentRuntimeId,
  });
  if (prepared.plugins?.installs) {
    (retryConfig.plugins ??= {}).installs = prepared.plugins.installs;
  }
  const providerConfig =
    retryConfig.models?.providers?.[parseInferenceRef(params.modelRef).provider];
  const apiKeyHeader = Boolean(providerConfig?.headers?.["api-key"]);
  if (apiKeyHeader && providerConfig?.headers) {
    delete providerConfig.headers["api-key"];
  }
  candidate.credential.setup = {
    replacement,
    modelRef: params.modelRef,
    configJson: JSON.stringify(retryConfig),
    authChoice: params.authChoice,
    pluginId: params.pluginId,
    agentRuntimeId: params.agentRuntimeId,
    ...(apiKeyHeader ? { apiKeyHeader: true as const } : {}),
  };
  await params.beforePersistentEffect?.();
  if (params.persistAuthProfiles) {
    await params.persistAuthProfiles([candidate]);
    const credential = (await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir))
      .profiles[candidate.profileId];
    if (!credential) {
      throw new Error(
        "The saved setup credential could not be read. Check Model Setup before retrying.",
      );
    }
    return { profile: { ...candidate, credential }, config: prepared };
  }
  const profiles = await persistProviderAuthProfilesAfterLogin({
    profiles: [candidate],
    config: prepared,
    agentDir: params.agentDir,
    beforeWrite: params.beforeWrite,
  });
  return { profile: profiles[0]!, config: prepared };
}

async function stagePreparedCandidate(
  ctx: StageContext,
  params: {
    result: ProviderAuthResult;
    config: OpenClawConfig;
    credentialState: "new" | "saved";
    choice?: ProviderAuthChoiceMetadata;
    provider?: ProviderPlugin;
    pluginId?: string;
    modelRef?: string;
    modelTarget?: "utility";
    pendingPluginInstalls?: Record<string, PluginInstallRecord>;
    agentRuntimeId?: string;
  },
): Promise<StagedCandidate | StageFailure> {
  const modelTarget = params.choice?.modelTarget ?? params.modelTarget;
  const roleError = validateSetupModelTarget(modelTarget, ctx.params.modelTarget);
  if (roleError) {
    return roleError;
  }
  assertUtilitySeparation(ctx, modelTarget);
  const resolvedModel = resolveSetupModel({
    label: params.provider?.label ?? params.choice?.choiceLabel ?? "Custom provider",
    providerId:
      params.provider?.id ??
      params.choice?.providerId ??
      parseInferenceRef(params.result.defaultModel ?? "").provider,
    defaultModel: params.result.defaultModel,
    // A free sign-in only ever selects the model its provider returned, whatever the caller asked.
    modelRef: params.choice?.onboardingFree
      ? params.result.defaultModel
      : (params.modelRef ?? ctx.params.modelRef),
  });
  if (typeof resolvedModel !== "string") {
    return resolvedModel;
  }
  const ref = parseInferenceRef(resolvedModel);
  const normalizedModel = params.provider
    ?.normalizeModelId?.({ provider: ref.provider, modelId: ref.model })
    ?.trim();
  const modelRef = normalizedModel ? `${ref.provider}/${normalizedModel}` : resolvedModel;
  let profile = selectSetupCredential(params.result.profiles, modelRef, params.config);
  if (params.result.profiles.length > 0 && !profile) {
    return {
      error: `${params.provider?.label ?? ref.provider} did not return credentials for "${modelRef}".`,
    };
  }
  if (params.choice?.onboardingFree && params.credentialState === "new") {
    if (profile?.credential.type !== "api_key") {
      // Only API keys carry the entry that keeps a later setup on the free model.
      return { error: `${params.choice.choiceLabel} must return an API key to start free.` };
    }
    const { choiceLabel, methodId } = params.choice;
    const starterModel = params.provider?.auth.find(({ id }) => id === methodId)?.starterModel;
    if (!starterModel || normalizeAgentModelRefForConfig(starterModel) !== resolvedModel) {
      // A later setup checks the saved account with the starter model.
      return { error: `${choiceLabel} must declare ${resolvedModel} as its starter model.` };
    }
    const { metadata } = profile.credential;
    profile = {
      ...profile,
      credential: {
        ...profile.credential,
        metadata: { ...metadata, [FREE_SETUP_CHOICE_KEY]: params.choice.choiceId },
      },
    };
  }
  const pluginId = params.pluginId ?? params.choice?.pluginId ?? params.provider?.pluginId;
  const codex = params.config.plugins?.entries?.codex;
  const appServer = codex?.config?.appServer;
  const preparedCodexSignIn =
    params.credentialState === "new" &&
    ref.provider === "openai" &&
    codex?.enabled === true &&
    isRecord(appServer) &&
    (appServer.homeScope === "user" || appServer.homeScope === "agent");
  const preparedRuntime = prepareSetupModelRuntime({
    config: params.config,
    modelRef,
    agentId: ctx.routeAgentId,
    agentRuntimeId: params.agentRuntimeId ?? params.result.agentRuntimeId,
  });
  const agentRuntimeId =
    preparedRuntime.agentRuntimeId ?? (preparedCodexSignIn ? "codex" : "openclaw");
  let preparedConfig =
    params.credentialState === "new" && agentRuntimeId === "codex"
      ? withCodexHomeScope(preparedRuntime.config, "agent")
      : preparedRuntime.config;
  if (params.credentialState === "new" && agentRuntimeId !== "openclaw") {
    throwIfSetupInferenceCancelled(ctx.params);
    const installed = await ensureModelSelectionRuntimePlugins({
      cfg: preparedConfig,
      model: modelRef,
      agentId: ctx.routeAgentId,
      workspaceDir: ctx.workspace,
      prompter: ctx.params.prompter ?? createQuickstartNotePrompter(ctx.params.runtime),
      runtime: ctx.params.runtime,
      beforePersistentEffect: ctx.beforePersistentEffect,
      beforePersistentApply: () => throwIfSetupInferenceCancelled(ctx.params),
    });
    if (!installed.ok) {
      return { error: installed.message };
    }
    preparedConfig = installed.cfg;
  }
  if (profile && params.credentialState === "new") {
    const saved = await saveSetupCredential({
      agentId: ctx.routeAgentId,
      profile,
      config: preparedConfig,
      baseConfig: ctx.snapshot.runtimeConfig ?? ctx.snapshot.config,
      sourceConfig: ctx.snapshot.sourceConfig,
      modelRef,
      pluginId,
      authChoice: params.choice?.choiceId,
      agentRuntimeId,
      agentDir: ctx.agentDir,
      beforePersistentEffect: () => {
        assertUtilitySeparation(ctx, modelTarget);
        return ctx.beforePersistentEffect("credential");
      },
      beforeWrite: () => {
        throwIfSetupInferenceCancelled(ctx.params);
        assertUtilitySeparation(ctx, modelTarget);
      },
    });
    ctx.effects.credentialsSaved = true;
    ctx.params.onCredentialSaved?.();
    profile = saved.profile;
    preparedConfig = saved.config;
  }
  const config = projectSetupInferenceConfig({
    base: ctx.cfg,
    prepared: preparedConfig,
    modelRef,
    sourceModelRef: resolvedModel,
    agentId: ctx.routeAgentId,
    agentDir: ctx.agentDir,
    profileId: profile?.profileId,
    credential: profile?.credential,
    pluginId,
    agentRuntimeId,
    keepProviderKey: params.choice?.onboardingFree,
  });
  return {
    modelRef,
    ...(modelTarget ? { modelTarget } : {}),
    config,
    agentRuntimeId,
    authProfileId: profile?.profileId,
    pluginId,
    pendingPluginInstalls: preparedConfig.plugins?.installs ?? params.pendingPluginInstalls,
  };
}

function configuredSetupModelRefs(cfg: OpenClawConfig, agentId: string, provider: string) {
  const declared = Object.entries(cfg.models?.providers ?? {})
    .filter(([id]) => normalizeProviderId(id) === provider)
    .flatMap(([, entry]) => (entry.models ?? []).map((model) => `${provider}/${model.id}`))
    .map((raw) => parseModelRef(raw, DEFAULT_PROVIDER));
  const primary = resolveModelRefWithConfiguredAliases({
    cfg,
    agentId,
    raw: resolveAgentEffectiveModelPrimary(cfg, agentId) ?? "",
    defaultProvider: DEFAULT_PROVIDER,
  });
  return { primary: primary?.ref ?? null, declared };
}

type SavedCredentialModel = Pick<StagedCandidate, "modelRef" | "listedProvider">;

async function selectSavedCredentialModel(
  ctx: StageContext,
  params: {
    profileId: string;
    credential: AuthProfileCredential;
    plugin: ProviderPlugin;
    provider: string;
    label: string;
  },
): Promise<SavedCredentialModel | StageFailure> {
  const provider = normalizeProviderId(params.provider);
  const policy = createModelVisibilityPolicy({
    cfg: ctx.cfg,
    catalog: [],
    defaultProvider: DEFAULT_PROVIDER,
    agentId: ctx.routeAgentId,
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
  });
  const isOwn = (ref: ModelRef | null): ref is ModelRef =>
    ref !== null && normalizeProviderId(ref.provider) === provider;
  const toRef = (model: string) => `${provider}/${model}`;
  const refs = configuredSetupModelRefs(ctx.cfg, ctx.routeAgentId, provider);
  const allowedDeclared = refs.declared.flatMap((ref) =>
    isOwn(ref) && policy.allows(ref) ? [ref.model] : [],
  );
  const refusedConfigured = allowedDeclared.length < refs.declared.length;
  const catalog = loadManifestModelCatalog({ config: ctx.cfg, workspaceDir: ctx.workspace });
  const isLikelyChatModel = (
    id: string,
    listed?: ModelProviderConfig["models"][number]["inference"],
  ) =>
    [listed, findModelInCatalog(catalog, provider, id)?.inference].every(
      (inference) => inference?.chat !== false && inference?.chatEvidence !== "unlikely",
    );
  const declared = allowedDeclared.filter((id) => isLikelyChatModel(id));
  const current = isOwn(refs.primary) ? refs.primary.model : undefined;
  const configured = resolveMergedModelProviderConfig(ctx.cfg, provider);
  const findAuthored = (id: string) => findConfiguredProviderModel(configured, provider, id);
  const resolveShortfall = (
    id: string,
    row?: ModelProviderConfig["models"][number],
    route?: ModelProviderConfig,
    limits?: ReturnType<typeof capturedServingLimits>,
  ) => {
    const model = findAuthored(id);
    const api = row?.api ?? route?.api;
    const baseUrl = row?.baseUrl ?? route?.baseUrl;
    const listed = modelTransportRoutesPhysicallyMatch(
      { api, baseUrl },
      { api: model?.api ?? configured?.api, baseUrl: model?.baseUrl },
    )
      ? row
      : undefined;
    const { tokens } = resolveContextWindowInfo({
      cfg: ctx.cfg,
      provider,
      modelId: id,
      modelContextTokens: listed?.contextTokens,
      modelContextWindow: listed?.contextWindow,
      modelServingContextWindow:
        listed &&
        readModelServingContextWindow({
          id: listed.id,
          provider,
          api,
          baseUrl,
          servingContextLimit: limits?.find((limit) => limit.id === listed.id),
        }),
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    });
    return resolveSetupContextShortfall({ modelLabel: toRef(id) }, tokens);
  };
  const { isSelfHostedDiscoverySkippedByConfig } =
    await import("../plugins/provider-self-hosted-discovery.js");
  const discoverySkipped = isSelfHostedDiscoverySkippedByConfig(ctx.cfg, provider);
  const docsPath = params.plugin.docsPath;
  const docs = docsPath
    ? ` See https://docs.openclaw.ai${docsPath.startsWith("/") ? "" : "/"}${docsPath}.`
    : "";
  const policyRefusal = {
    error: `No model from ${params.label} is allowed by ${policy.allowConfigPath ?? policy.allowRepairConfigPath}. Allow one there.`,
  };
  const declaredOnly = ctx.cfg.models?.mode === "replace";
  const preferDeclared = (ids: readonly string[]) =>
    ids.find((id) => id === current) ?? ids.find((id) => !resolveShortfall(id)) ?? ids[0];
  const preferredDeclared = preferDeclared(declared);
  const separate = declared.filter(
    (id) =>
      !modelTransportRoutesPhysicallyMatch(
        { baseUrl: configured?.baseUrl },
        { baseUrl: findAuthored(id)?.baseUrl },
      ),
  );
  const selectDeclared = (id: string) => {
    const error = id === current ? undefined : resolveShortfall(id);
    return error ? { error } : { modelRef: toRef(id) };
  };
  if (declaredOnly) {
    if (preferredDeclared) {
      return selectDeclared(preferredDeclared);
    }
    return refusedConfigured
      ? policyRefusal
      : {
          error: `OpenClaw found no declared chat model for ${params.label}, and models.mode "replace" uses only declared models. Declare a model for the provider.${docs}`,
        };
  }
  return await withPreparedSetupCredentialAccess<SavedCredentialModel | StageFailure>(
    ctx,
    { config: ctx.cfg },
    params.profileId,
    async (runtimeCredential) => {
      const authStore = await loadAuthProfileStoreWithoutExternalProfilesAsync(ctx.agentDir);
      const saved = runtimeCredential?.materialized ?? params.credential;
      let listed: ModelProviderConfig | undefined;
      let servingLimits: ReturnType<typeof capturedServingLimits>;
      let own: readonly ProviderCatalogOutcome[] = [];
      const unscoped: ProviderCatalogOutcome[] = [];
      let failed = false;
      try {
        own = await loadSelectedProviderAccountCatalog({
          provider: params.plugin,
          providerId: provider,
          profileId: params.profileId,
          authStore: {
            ...authStore,
            profiles: { ...authStore.profiles, [params.profileId]: saved },
          },
          config: ctx.cfg,
          agentDir: ctx.agentDir,
          workspaceDir: ctx.workspace,
          refresh: true,
          isCurrent: () => !ctx.params.signal?.aborted,
          assertCurrent: () => throwIfSetupInferenceCancelled(ctx.params),
          onUnscopedOutcome: (outcome) => {
            unscoped.push(outcome);
          },
          onProviders: (providers) => {
            listed = providers[provider];
            servingLimits = capturedServingLimits(provider);
          },
        });
      } catch {
        throwIfSetupInferenceCancelled(ctx.params);
        failed = true;
      }
      throwIfSetupInferenceCancelled(ctx.params);
      const reported = [...own, ...unscoped];
      if (reported.some((outcome) => outcome.status === "auth-rejected")) {
        return {
          error: `${params.label} rejected the model list request. Your key is saved. Check the key and any request authentication configured for ${params.label}.`,
        };
      }
      const unlistable = {
        error: `OpenClaw could not list models from ${params.label}. Check that its server is running and reachable.`,
      };
      if (
        failed ||
        unscoped.some((outcome) => outcome.status === "unavailable") ||
        (own.length > 0 && !own.some((outcome) => outcome.status === "ready"))
      ) {
        const fallback = preferDeclared(separate);
        return fallback ? selectDeclared(fallback) : unlistable;
      }
      if (!listed && reported.length === 0) {
        if (preferredDeclared) {
          return selectDeclared(preferredDeclared);
        }
        if (!discoverySkipped) {
          return unlistable;
        }
        return refusedConfigured
          ? policyRefusal
          : {
              error: `OpenClaw found no declared chat model for ${params.label} and model discovery is off for it. Declare a model for the provider or turn on model discovery.${docs}`,
            };
      }
      const listings = [own, unscoped]
        .map((outcomes) => outcomes.map(readListedModelIds).filter((ids) => ids !== undefined))
        .find((ids) => ids.length > 0);
      const chatModels = (listed?.models ?? []).filter(
        (model) =>
          listings?.some((ids) => ids.includes(model.id)) !== false &&
          isLikelyChatModel(model.id, model.inference),
      );
      const findListed = (wanted: string) =>
        chatModels.find(
          ({ id }) => id === wanted || parseModelRef(toRef(id), DEFAULT_PROVIDER)?.model === wanted,
        ) ??
        findModelByNativeAlias(
          chatModels.map((model) => ({ ...model, provider })),
          provider,
          wanted,
        );
      const toChoices = (row: (typeof chatModels)[number] | undefined, wanted = row?.id) => {
        const id = wanted && findAuthored(wanted) ? wanted : row?.id;
        return id && (row || separate.includes(id)) && policy.allows({ provider, model: id })
          ? [{ id, row, error: resolveShortfall(id, row, listed, servingLimits) }]
          : [];
      };
      const declaredChoices = declared.flatMap((id) => toChoices(findListed(id), id));
      const otherChoices = chatModels
        .filter(({ id }) => !declaredChoices.some(({ row }) => row?.id === id))
        .flatMap((row) => toChoices(row));
      const probe = selectProbeModel({
        provider,
        candidates: new Map(),
        catalog: otherChoices.flatMap(({ id, error }) => (error ? [] : [{ provider, id }])),
        config: ctx.cfg,
        profile: params.credential,
      });
      const selected =
        (current ? toChoices(findListed(current), current)[0] : undefined) ??
        declaredChoices.find(({ error }) => !error) ??
        otherChoices.find(({ id }) => id === probe?.model);
      if (selected) {
        const modelRef = toRef(selected.id);
        return !listed || !selected.row || findAuthored(selected.id)
          ? { modelRef }
          : { modelRef, listedProvider: { ...listed, models: [selected.row] } };
      }
      const shortfall = [...declaredChoices, ...otherChoices][0]?.error;
      if (shortfall) {
        return { error: shortfall };
      }
      if (chatModels.length > 0 && !policy.allowAny) {
        return policyRefusal;
      }
      return { error: `${params.label} has no model available yet. Add one on its server.${docs}` };
    },
    ({ status, error }) => ({ status, error }),
  );
}

export async function stageSavedAuthCandidate(
  ctx: StageContext,
  profileId: string,
): Promise<StagedCandidate | StageFailure> {
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(ctx.agentDir);
  const credential = store.profiles[profileId];
  if (!credential) {
    return {
      error: "That saved sign-in is no longer available. Open Model Setup and choose again.",
    };
  }
  const saved = credential.setup;
  const choices = resolveManifestProviderAuthChoices({
    config: ctx.cfg,
    workspaceDir: ctx.workspace,
    includeUntrustedWorkspacePlugins: false,
    includeWorkspacePlugins: false,
  });
  const choice = findSetupCredentialChoice(choices, credential);
  if (saved?.authChoice && !choice) {
    return {
      error: "The saved sign-in's provider is no longer available. Review installed providers.",
    };
  }
  const roleError = validateSetupModelTarget(choice?.modelTarget, ctx.params.modelTarget);
  if (roleError) {
    return roleError;
  }
  assertUtilitySeparation(ctx, choice?.modelTarget);
  const materialize = async (
    loaded?: SetupProviderAuthMethod,
  ): Promise<StagedCandidate | StageFailure> => {
    if (!saved && !loaded) {
      return {
        error:
          "Choose this provider's endpoint and model again. Your saved sign-in is still available.",
      };
    }
    let modelRef = saved?.modelRef ?? loaded?.method.starterModel;
    const requested = ctx.params.modelRef?.trim();
    if (
      choice?.onboardingFree &&
      modelRef &&
      requested &&
      normalizeAgentModelRefForConfig(requested) !== normalizeAgentModelRefForConfig(modelRef)
    ) {
      return {
        error: `This free sign-in only checks ${modelRef}. To use another model, finish setup, then run openclaw models set.`,
      };
    }
    let selection: Pick<StagedCandidate, "autoSelectedModel" | "listedProvider"> = {};
    if (!modelRef && loaded && !requested) {
      const selected = await selectSavedCredentialModel(ctx, {
        profileId,
        credential,
        plugin: loaded.provider,
        provider: choice?.providerId ?? loaded.provider.id,
        label: loaded.provider.label,
      });
      if ("error" in selected) {
        return selected;
      }
      modelRef = selected.modelRef;
      selection = { autoSelectedModel: true, listedProvider: selected.listedProvider };
    }
    const { validateConfigObjectRaw } = await import("../config/validation-core.js");
    const storedConfig = saved
      ? validateConfigObjectRaw(
          mergeSavedSetupInferenceConfig(ctx.snapshot.sourceConfig, JSON.parse(saved.configJson)),
        )
      : undefined;
    if (storedConfig && !storedConfig.ok) {
      return {
        error:
          "The saved connection settings are no longer valid. Choose the provider settings again.",
      };
    }
    const pluginId = choice?.pluginId;
    const entries = storedConfig?.config.plugins?.entries;
    if (
      pluginId &&
      loaded &&
      entries?.[pluginId]?.enabled === true &&
      loaded.config.plugins?.entries?.[pluginId]?.enabled === undefined
    ) {
      delete entries[pluginId].enabled;
      if (Object.keys(entries[pluginId]).length === 0) {
        delete entries[pluginId];
      }
    }
    const config = applyProviderPluginAuthMethodResultConfig({
      config: storedConfig?.config ?? loaded?.config ?? ctx.cfg,
      result: { profiles: [{ profileId, credential }] },
    });
    if (saved?.apiKeyHeader && credential.type === "api_key") {
      const providerConfig = config.models?.providers?.[parseInferenceRef(saved.modelRef).provider];
      const key = credential.keyRef ?? credential.key;
      if (providerConfig && key) {
        (providerConfig.headers ??= {})["api-key"] = key;
      }
    }
    ctx.effects.credentialsSaved = true;
    const staged = await stagePreparedCandidate(ctx, {
      result: { profiles: [{ profileId, credential }], defaultModel: modelRef },
      config,
      credentialState: "saved",
      choice,
      provider: loaded?.provider,
      pluginId: saved?.pluginId,
      agentRuntimeId: saved?.agentRuntimeId,
      pendingPluginInstalls: config.plugins?.installs,
    });
    return "error" in staged ? staged : { ...staged, ...selection };
  };
  return choice
    ? withSetupProviderAuthMethod({ ...ctx, choice, activation: ctx.params }, materialize)
    : materialize();
}

export async function stageProviderAutoCandidate(
  ctx: StageContext,
  choiceId: string,
): Promise<StagedCandidate | StageFailure> {
  const choice = resolveManifestProviderAuthChoice(choiceId, {
    config: ctx.cfg,
    workspaceDir: ctx.workspace,
    includeUntrustedWorkspacePlugins: false,
    includeWorkspacePlugins: false,
  });
  if (
    !choice ||
    choice.appGuidedDiscovery !== true ||
    !supportsSetupTextInference(choice.onboardingScopes)
  ) {
    return { error: "That detected provider is no longer available on this Gateway." };
  }
  const roleError = validateSetupModelTarget(choice.modelTarget, ctx.params.modelTarget);
  if (roleError) {
    return roleError;
  }
  assertUtilitySeparation(ctx, choice.modelTarget);
  return await withSetupProviderAuthMethod(
    { ...ctx, choice, activation: ctx.params },
    async (loaded) => {
      const guidedSetup = loaded.method.appGuidedSetup;
      const modelRef = ctx.params.modelRef?.trim();
      if (!guidedSetup || !modelRef) {
        return { error: "The detected provider model is missing. Run detection again." };
      }
      let prepared: ProviderAuthResult | null;
      try {
        prepared = await guidedSetup.prepare({
          config: loaded.config,
          env: process.env,
          workspaceDir: ctx.workspace,
          modelRef,
          ...(ctx.params.signal ? { signal: ctx.params.signal } : {}),
        });
      } catch (error) {
        throwIfSetupInferenceCancelled(ctx.params);
        return { error: formatErrorMessage(error) };
      }
      if (!prepared || normalizeAgentModelRefForConfig(prepared.defaultModel ?? "") !== modelRef) {
        return {
          error: `${choice.choiceLabel} could not prepare the detected model. Run detection again.`,
        };
      }
      return await stagePreparedCandidate(ctx, {
        result: prepared,
        config: applyProviderPluginAuthMethodResultConfig({
          config: loaded.config,
          result: prepared,
        }),
        choice,
        modelRef,
        credentialState: "new",
      });
    },
  );
}

export async function stageProviderAuthCandidate(
  ctx: StageContext,
  interactive: boolean,
  agentRuntimeId?: string,
): Promise<StagedCandidate | StageFailure> {
  const { params } = ctx;
  const apiKey = params.apiKey?.trim();
  if (!interactive && !apiKey) {
    return { error: "Enter an API key or token first." };
  }
  const authChoice = params.authChoice?.trim();
  if (interactive && authChoice === "custom-api-key") {
    const roleError = validateSetupModelTarget(undefined, params.modelTarget);
    if (roleError) {
      return roleError;
    }
    if (params.isRemoteProviderAuth ?? params.surface === "gateway") {
      return {
        error:
          "For a custom provider, run openclaw onboard --auth-choice custom-api-key on the Gateway host, then return here and refresh connections.",
      };
    }
    if (!params.prompter) {
      return { error: "Custom provider setup requires an interactive setup session." };
    }
    const { promptCustomApiConfig } = await import("../commands/onboard-custom.js");
    const prepared = await waitForProviderAuth(
      promptCustomApiConfig({
        config: ctx.cfg,
        runtime: params.runtime,
        prompter: params.prompter,
        target: { agentId: ctx.routeAgentId, agentDir: ctx.agentDir, workspaceDir: ctx.workspace },
        setAsPrimary: false,
        verification: "deferred",
      }),
      params.signal,
    );
    throwIfSetupInferenceCancelled(params);
    const { config, profiles } = prepareCustomSetupCredentials(prepared);
    return await stagePreparedCandidate(ctx, {
      result: { profiles, defaultModel: `${prepared.providerId}/${prepared.modelId}` },
      config,
      credentialState: "new",
      agentRuntimeId,
    });
  }
  const choice = authChoice
    ? resolveManifestProviderAuthChoice(authChoice, {
        config: ctx.cfg,
        workspaceDir: ctx.workspace,
        includeUntrustedWorkspacePlugins: false,
        includeWorkspacePlugins: false,
      })
    : undefined;
  const installEntry = authChoice
    ? resolveProviderInstallCatalogEntry(authChoice, {
        config: ctx.cfg,
        workspaceDir: ctx.workspace,
        includeUntrustedWorkspacePlugins: false,
      })
    : undefined;
  const managedWizardChoice = !choice
    ? installEntry && supportsSetupTextInference(installEntry.onboardingScopes)
      ? installEntry
      : undefined
    : supportsSetupTextInference(choice.onboardingScopes) &&
        (choice.appGuidedSecret === true ||
          (!choice.appGuidedAuth && choice.appGuidedDiscovery !== true))
      ? { pluginId: choice.pluginId, label: choice.groupLabel ?? choice.choiceLabel }
      : undefined;
  if (choice?.onboardingFree && params.selectModel === false) {
    return {
      error:
        "This free sign-in must select its free model. Open Models in the Control UI, or run openclaw onboard, and start free there.",
    };
  }
  const roleError = validateSetupModelTarget(
    choice?.modelTarget ?? installEntry?.modelTarget,
    params.modelTarget,
  );
  if (roleError) {
    return roleError;
  }
  assertUtilitySeparation(ctx, choice?.modelTarget ?? installEntry?.modelTarget);
  if (interactive && authChoice && managedWizardChoice) {
    if (!params.prompter) {
      return { error: "Installing this provider requires an interactive setup session." };
    }
    return await prepareAuthChoiceLoadedPluginProvider(
      {
        authChoice,
        config: ctx.cfg,
        runtime: params.runtime,
        prompter: params.prompter,
        agentDir: ctx.agentDir,
        agentId: ctx.routeAgentId,
        workspaceDir: ctx.workspace,
        setDefaultModel: false,
        selectSetupModel: params.selectModel !== false,
        preserveExistingDefaultModel: true,
        signal: params.signal,
        assertCurrent: () => throwIfSetupInferenceCancelled(params),
        isRemote: params.isRemoteProviderAuth ?? params.surface === "gateway",
        nodes: await loadGatewayProviderAuthNodes(params.surface),
        beforePersistentEffect: ctx.beforePersistentEffect,
      },
      async (prepared, provider) => {
        throwIfSetupInferenceCancelled(params);
        const selectedModel = prepared?.utilityModelOverride ?? prepared?.agentModelOverride;
        if (!prepared || prepared.retrySelection || !selectedModel?.trim()) {
          return {
            error:
              prepared?.installError ||
              `${managedWizardChoice.label} was not installed and configured. Review the installer details and try again.`,
          };
        }
        return await stagePreparedCandidate(ctx, {
          result: { profiles: prepared.authProfiles, defaultModel: selectedModel },
          ...(prepared.modelTarget ? { modelTarget: prepared.modelTarget } : {}),
          config: prepared.config,
          credentialState: "new",
          choice,
          provider,
          pendingPluginInstalls: prepared.pendingPluginInstalls,
          agentRuntimeId,
        });
      },
    );
  }
  const unavailable = interactive
    ? "That provider setup is not available on this Gateway."
    : "That key-based provider is not available on this Gateway.";
  if (
    !choice ||
    !supportsSetupTextInference(choice.onboardingScopes) ||
    (!interactive && !supportsSetupManualSecret(choice)) ||
    (interactive &&
      (choice.assistantVisibility === "manual-only" ||
        (!choice.appGuidedAuth && choice.appGuidedDiscovery !== true)))
  ) {
    return { error: unavailable };
  }
  return await withSetupProviderAuthMethod(
    { ...ctx, choice, activation: params },
    async (loaded) => {
      const { method } = loaded;
      if (
        interactive &&
        choice.appGuidedDiscovery !== true &&
        method.kind !== "oauth" &&
        method.kind !== "device_code"
      ) {
        return { error: unavailable };
      }
      try {
        if (interactive && !params.prompter) {
          return { error: "This provider login requires an interactive setup session." };
        }
        throwIfSetupInferenceCancelled(params);
        const store = interactive
          ? await loadAuthProfileStoreWithoutExternalProfilesAsync(ctx.agentDir)
          : undefined;
        let result = await waitForProviderAuth(
          runProviderPluginAuthMethodUnpersisted({
            config: loaded.config,
            existingProfiles: store
              ? Object.entries(store.profiles)
                  .filter(([, credential]) => credential.provider === loaded.provider.id)
                  .map(([profileId, credential]) => ({ profileId, credential }))
              : undefined,
            runtime: params.runtime,
            method,
            agentDir: ctx.agentDir,
            workspaceDir: ctx.workspace,
            prompter: params.prompter ?? createQuickstartNotePrompter(params.runtime),
            signal: params.signal,
            assertCurrent: () => throwIfSetupInferenceCancelled(params),
            isRemote: params.isRemoteProviderAuth ?? params.surface === "gateway",
            nodes: await loadGatewayProviderAuthNodes(params.surface),
            browserAuthorization: params.browserAuthorization,
            ...(!interactive
              ? {
                  secretInputMode: "plaintext" as const,
                  allowSecretRefPrompt: false,
                  opts: {
                    token: apiKey!,
                    tokenProvider: loaded.provider.id,
                    ...(choice.optionKey ? { [choice.optionKey]: apiKey } : {}),
                    ...(params.modelRef
                      ? { customModelId: parseInferenceRef(params.modelRef).model }
                      : {}),
                  },
                }
              : {}),
          }),
          params.signal,
        );
        throwIfSetupInferenceCancelled(params);
        let config = applyProviderPluginAuthMethodResultConfig({ config: loaded.config, result });
        if (interactive && choice.appGuidedDiscovery === true) {
          const guided = method.appGuidedSetup;
          if (!guided) {
            return { error: unavailable };
          }
          const selectedModel = params.modelRef?.trim() || result.defaultModel;
          const selected = selectedModel
            ? { modelRef: selectedModel }
            : await guided.detect({
                config,
                env: process.env,
                workspaceDir: ctx.workspace,
                signal: params.signal,
              });
          if (!selected) {
            return {
              error: `${loaded.provider.label} setup completed, but no compatible model was found. Add a compatible model and try again.`,
            };
          }
          const prepared = await guided.prepare({
            config,
            env: process.env,
            workspaceDir: ctx.workspace,
            modelRef: selected.modelRef,
            signal: params.signal,
          });
          if (
            !prepared ||
            normalizeAgentModelRefForConfig(prepared.defaultModel ?? "") !== selected.modelRef
          ) {
            return {
              error: `${loaded.provider.label} could not prepare its detected model. Try setup again.`,
            };
          }
          config = applyProviderPluginAuthMethodResultConfig({ config, result: prepared });
          result = {
            ...prepared,
            profiles: [
              ...new Map(
                [...result.profiles, ...prepared.profiles].map((profile) => [
                  profile.profileId,
                  profile,
                ]),
              ).values(),
            ],
          };
        }
        return await stagePreparedCandidate(ctx, {
          result,
          config,
          choice,
          credentialState: "new",
          ...(choice.appGuidedDiscovery ? {} : { provider: loaded.provider }),
          agentRuntimeId,
          pendingPluginInstalls: config.plugins?.installs,
        });
      } catch (error) {
        if (error instanceof WizardCancelledError || error instanceof WizardNavigationError) {
          throw error;
        }
        if (error instanceof SetupInferenceCancelledError || params.signal?.aborted) {
          return { error: "Provider login was cancelled." };
        }
        if (params.browserAuthorization && readProviderAuthFailure(error)) {
          // The browser offers the right next step from the recorded reason.
          throw error;
        }
        return {
          error: `${loaded.provider.label} could not prepare this ${interactive ? "login" : "credential"} for app-guided setup: ${formatErrorMessage(error)}`,
        };
      }
    },
  );
}
