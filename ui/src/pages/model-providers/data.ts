import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../../../../src/agents/agent-runtime-id.js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { AgentModelConfig } from "../../../../src/config/types.agents-shared.js";
import type {
  ProviderUsageSnapshot,
  UsageSummary,
} from "../../../../src/infra/provider-usage.types.js";
import { isSecretRef } from "../../../../src/secrets/ref-contract.js";
import type {
  AgentsListResult,
  FastMode,
  ModelAuthStatusProvider,
  ModelAuthStatusProfile,
  ModelAuthStatusResult,
  ModelCatalogEntry,
  ModelCatalogProviderOutcome,
} from "../../api/types.ts";
import {
  providerDisplayLabel,
  type ProviderPresentation,
} from "../../components/provider-icon-data.ts";
import {
  listSelectableAgents,
  normalizeAgentLabel,
  resolveAgentConfig,
  resolveAgentModelPrimary,
} from "../../lib/agents/display.ts";
import { createAgentConfigEntryLookup } from "../../lib/config/config-state-model.ts";
import {
  canonicalModelAuthProviderId,
  hasRoutineOAuthExpiry,
  isMonitoredAuthProvider,
  listEffectiveModelAuthProviders,
} from "../../lib/model-auth.ts";
import type { ModelCatalogPresentation } from "../../lib/model-catalog-store.ts";
import {
  modelSettingFallbacks,
  modelSettingPrimary,
  readModelSetting,
} from "../../lib/model-setting.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";

export type ModelProviderAuthKind = "ok" | "expiring" | "expired" | "missing" | "api-key";

export type ModelProviderLogoutTarget = {
  provider: string;
  profileIds: string[];
  oauthAccountActions?: ModelAuthStatusProvider["oauthAccountActions"];
};

export type ModelProviderRemovalTarget = { provider: string; credentialType?: "api_key" };

export type ModelProviderPendingLogout = { cardId: string; label: string } & (
  | {
      target: ModelProviderLogoutTarget;
      disconnect?: { label: string };
    }
  | { removeConfigKey: string; defaultModels?: string }
  | {
      removeTargets: ModelProviderRemovalTarget[];
      keptSource?: string;
      configKey?: string;
      defaultModels?: string;
    }
);

export type ModelProviderCard = ProviderPresentation & {
  id: string;
  configKey?: string;
  configKeys: string[];
  configAuthMode?: string;
  apiKeySupported?: boolean;
  credentialProviderIds: string[];
  logoutTargets: ModelProviderLogoutTarget[];
  displayName: string;
  auth?: {
    kind: ModelProviderAuthKind;
    expiryLabel?: string;
  };
  profiles: ModelAuthStatusProfile[];
  profileProviderIds: Record<string, string>;
  profileOrders: Record<string, string[]>;
  profileOrderExplicitProviders: string[];
  profileOrderStoredProviders: string[];
  profileOrderLocks: Record<string, NonNullable<ModelAuthStatusProvider["profileOrderLocked"]>>;
  apiKey?: ModelAuthStatusProvider["apiKey"];
  voiceApiKeyRequired?: true;
  configApiKeys: Array<{ key: string; reference: boolean }>;
  modelCount: number;
  availableModelCount: number;
  unknownModelCount: number;
  catalogStatus?: ModelCatalogProviderOutcome["status"];
  checkingModels?: boolean;
  directCatalog?: true;
  nativeOnly?: true;
  unusedLoginExpired?: true;
  usage?: ProviderUsageSnapshot;
};

type ConfiguredModelProvider = ProviderPresentation & {
  key: string;
  hasApiKey: boolean;
  apiKeyReference?: boolean;
  authMode?: string;
};

type ModelProviderCardsInput = {
  authStatus: ModelAuthStatusResult | null;
  models: ModelCatalogEntry[] | null;
  providerOutcomes?: ModelCatalogProviderOutcome[];
  pendingProviders?: readonly string[];
  catalogRequestFailed?: boolean;
  refreshFailures?: ModelCatalogPresentation["refreshFailures"];
  /** Missing when the config is not available, so nothing is known about its models. */
  unlistedModelRefs?: readonly string[];
  configProviders?: ConfiguredModelProvider[];
  providerPresentations?: Record<string, ProviderPresentation>;
  providerUsage: UsageSummary | null;
};

type CardDraft = {
  ids: Set<string>;
  card: ModelProviderCard;
  fallbackPresentation?: ProviderPresentation;
  hasModelAuth: boolean;
  nativeModelCount: number;
  catalogOutcome?: ModelCatalogProviderOutcome;
};

const CATALOG_OUTCOME_PRIORITY = {
  provider: ["auth-rejected", "unavailable", "ready"],
  profile: ["ready", "auth-rejected", "unavailable"],
} as const;

function findDraft(drafts: CardDraft[], ids: string[]): CardDraft | undefined {
  return drafts.find((draft) => ids.some((id) => draft.ids.has(id)));
}

function ensureDraft(drafts: CardDraft[], id: string, displayName: string): CardDraft {
  const existing = findDraft(drafts, [id]);
  if (existing) {
    return existing;
  }
  const draft: CardDraft = {
    ids: new Set([id]),
    card: {
      id,
      displayName,
      profiles: [],
      profileProviderIds: {},
      profileOrders: {},
      profileOrderExplicitProviders: [],
      profileOrderStoredProviders: [],
      profileOrderLocks: {},
      credentialProviderIds: [],
      logoutTargets: [],
      configKeys: [],
      configApiKeys: [],
      modelCount: 0,
      availableModelCount: 0,
      unknownModelCount: 0,
    },
    hasModelAuth: false,
    nativeModelCount: 0,
  };
  drafts.push(draft);
  return draft;
}

function addProviderId(ids: string[], provider: string): void {
  const normalized = normalizeProviderId(provider);
  if (normalized && !ids.some((candidate) => normalizeProviderId(candidate) === normalized)) {
    ids.push(provider);
  }
}

function addLogoutTarget(
  targets: ModelProviderLogoutTarget[],
  provider: string,
  profileIds: string[],
  oauthAccountActions: ModelAuthStatusProvider["oauthAccountActions"],
): void {
  if (profileIds.length === 0) {
    return;
  }
  const normalized = normalizeProviderId(provider);
  const existing = targets.find(
    (candidate) => normalizeProviderId(candidate.provider) === normalized,
  );
  if (!existing) {
    targets.push({
      provider,
      profileIds: [...new Set(profileIds)],
      ...(oauthAccountActions ? { oauthAccountActions } : {}),
    });
    return;
  }
  existing.profileIds = [...new Set([...existing.profileIds, ...profileIds])];
}

export function buildModelProviderCards(input: ModelProviderCardsInput): ModelProviderCard[] {
  const drafts: CardDraft[] = [];
  const providerDraft = (provider: string, displayName?: string) => {
    const id = canonicalModelAuthProviderId(provider);
    return id ? ensureDraft(drafts, id, displayName || providerDisplayLabel(id)) : undefined;
  };
  const apiKeyCapabilities = new Map<string, boolean>();
  const apiKeySources = new Map(
    input.authStatus?.providers.map((provider) => [
      normalizeProviderId(provider.provider),
      provider.apiKey?.source,
    ]),
  );
  const profileOrdersByAuthProvider = new Map<string, string[]>();
  const explicitOrderProviders = new Set<string>();
  for (const capability of input.authStatus?.providerCapabilities ?? []) {
    const id = canonicalModelAuthProviderId(capability.provider);
    if (!id) {
      continue;
    }
    apiKeyCapabilities.set(id, apiKeyCapabilities.get(id) === true || capability.apiKeySupported);
  }

  for (const provider of input.configProviders ?? []) {
    const draft = providerDraft(provider.key);
    if (!draft) {
      continue;
    }
    draft.fallbackPresentation ??= provider;
    const { card } = draft;
    card.configKeys.push(provider.key);
    card.configKey ??= provider.key;
    if (provider.hasApiKey) {
      card.configKey = provider.key;
      card.configApiKeys.push({
        key: provider.key,
        reference:
          provider.apiKeyReference === true ||
          apiKeySources.get(normalizeProviderId(provider.key)) === "env",
      });
      addProviderId(card.credentialProviderIds, provider.key);
    }
    if (provider.authMode !== undefined) {
      card.configAuthMode = provider.authMode;
    }
  }

  for (const provider of input.pendingProviders ?? []) {
    const draft = providerDraft(provider);
    if (draft) {
      draft.card.checkingModels = true;
    }
  }

  for (const outcome of input.providerOutcomes ?? []) {
    const draft = providerDraft(outcome.provider);
    if (!draft) {
      continue;
    }
    if (normalizeProviderId(outcome.provider) === draft.card.id) {
      draft.card.directCatalog = true;
    }
    const current = draft.catalogOutcome;
    const providerWide = outcome.profileId === undefined;
    const priority = CATALOG_OUTCOME_PRIORITY[providerWide ? "provider" : "profile"];
    if (
      !current ||
      (providerWide !== (current.profileId === undefined)
        ? providerWide
        : priority.indexOf(outcome.status) < priority.indexOf(current.status))
    ) {
      draft.catalogOutcome = outcome;
    }
  }

  for (const entry of input.models ?? []) {
    const draft = providerDraft(entry.provider);
    if (!draft) {
      continue;
    }
    if (draft.card.modelCount === 0) {
      draft.fallbackPresentation = entry;
    }
    draft.card.modelCount += 1;
    if (entry.available === true) {
      draft.card.availableModelCount += 1;
      const runtime = entry.agentRuntime?.id;
      if (runtime !== "openclaw" && !isDefaultAgentRuntimeId(runtime)) {
        draft.nativeModelCount += 1;
      }
    } else if (entry.available === undefined) {
      draft.card.unknownModelCount += 1;
    }
  }

  for (const { card, nativeModelCount } of drafts) {
    if (card.modelCount > 0 && nativeModelCount === card.modelCount) {
      card.nativeOnly = true;
    }
  }

  for (const provider of input.authStatus?.providers ?? []) {
    const id = canonicalModelAuthProviderId(provider.provider);
    if (!id) {
      continue;
    }
    const canonicalId = provider.usage
      ? canonicalModelAuthProviderId(provider.usage.providerId)
      : id;
    const ids = [...new Set([id, canonicalId])];
    const existing = findDraft(drafts, ids);
    const draft = existing ?? ensureDraft(drafts, canonicalId, providerDisplayLabel(canonicalId));
    for (const candidate of ids) {
      draft.ids.add(candidate);
    }
    draft.card.displayName = provider.displayName || draft.card.displayName;
    draft.card.profiles.push(...provider.profiles);
    if (provider.profiles.length > 0) {
      const authProvider = provider.authProvider || provider.provider;
      for (const profile of provider.profiles) {
        draft.card.profileProviderIds[profile.profileId] = authProvider;
      }
      if (provider.profileOrder !== undefined) {
        explicitOrderProviders.add(authProvider);
      }
      const order = provider.profileOrder ?? provider.profiles.map((profile) => profile.profileId);
      profileOrdersByAuthProvider.set(authProvider, [
        ...new Set([...(profileOrdersByAuthProvider.get(authProvider) ?? []), ...order]),
      ]);
      draft.card.profileOrders[authProvider] = order;
      if (
        provider.profileOrderStored === true &&
        !draft.card.profileOrderStoredProviders.includes(authProvider)
      ) {
        draft.card.profileOrderStoredProviders.push(authProvider);
      }
      if (provider.profileOrderLocked !== undefined) {
        draft.card.profileOrderLocks[authProvider] ??= provider.profileOrderLocked;
      }
    }
    if (provider.apiKey || provider.profiles.length > 0) {
      addProviderId(draft.card.credentialProviderIds, provider.provider);
    }
    addLogoutTarget(
      draft.card.logoutTargets,
      provider.provider,
      provider.profiles
        .filter((profile) => profile.logoutSupported === true)
        .map((profile) => profile.profileId),
      provider.oauthAccountActions,
    );
    draft.card.apiKey ??= provider.apiKey;
    if (provider.voiceApiKeyRequired) {
      draft.card.voiceApiKeyRequired = true;
    }
    draft.hasModelAuth ||= isMonitoredAuthProvider(provider) || apiKeyCapabilities.has(id);
    const usage = provider.usage;
    if (usage && !draft.card.usage) {
      draft.card.usage = {
        provider: usage.providerId,
        displayName: provider.displayName,
        windows: usage.windows,
        ...(usage.updatedAt ? { updatedAt: usage.updatedAt } : {}),
        ...(usage.usageSource ? { usageSource: usage.usageSource } : {}),
        ...(usage.authProfileId ? { authProfileId: usage.authProfileId } : {}),
        ...(usage.summary ? { summary: usage.summary } : {}),
        ...(usage.plan ? { plan: usage.plan } : {}),
        ...(usage.billing?.length ? { billing: usage.billing } : {}),
      };
    }
  }

  for (const draft of drafts) {
    draft.card.profileOrderExplicitProviders = Object.keys(draft.card.profileOrders).filter(
      (provider) => explicitOrderProviders.has(provider),
    );
    for (const authProvider of Object.keys(draft.card.profileOrders)) {
      const completeOrder = profileOrdersByAuthProvider.get(authProvider);
      if (completeOrder) {
        draft.card.profileOrders[authProvider] = completeOrder;
      }
    }
  }

  const listIncomplete = (id: string) =>
    input.catalogRequestFailed === true ||
    !input.unlistedModelRefs ||
    input.unlistedModelRefs.some(
      (ref) => !ref.includes("/") || normalizeProviderId(ref.split("/", 1)[0]!) === id,
    ) ||
    input.refreshFailures?.some(
      ({ provider }) => !provider || canonicalModelAuthProviderId(provider) === id,
    ) === true;
  const routeAuthProviders: ModelAuthStatusProvider[] = [];
  for (const provider of input.authStatus?.providers ?? []) {
    const draft = findDraft(drafts, [canonicalModelAuthProviderId(provider.provider)]);
    if (
      provider.status === "expired" &&
      draft?.card.nativeOnly &&
      draft.catalogOutcome?.status === "ready" &&
      !listIncomplete(draft.card.id) &&
      !hasRoutineOAuthExpiry("expired", draft.card.profiles)
    ) {
      draft.card.unusedLoginExpired = true;
    } else {
      routeAuthProviders.push(provider);
    }
  }
  for (const provider of listEffectiveModelAuthProviders(routeAuthProviders)) {
    const draft = findDraft(drafts, [canonicalModelAuthProviderId(provider.provider)]);
    if (draft) {
      draft.card.auth = {
        kind: provider.status === "static" ? "api-key" : provider.status,
        ...(provider.expiry?.label ? { expiryLabel: provider.expiry.label } : {}),
      };
    }
  }

  const providerUsage = new Map<string, { displayName: string; snapshot: ProviderUsageSnapshot }>();
  for (const snapshot of input.providerUsage?.providers ?? []) {
    const id = canonicalModelAuthProviderId(snapshot.provider);
    if (id) {
      providerUsage.set(id, {
        displayName: providerUsage.get(id)?.displayName ?? snapshot.displayName,
        snapshot,
      });
    }
  }
  for (const [id, { displayName, snapshot }] of providerUsage) {
    ensureDraft(drafts, id, displayName || providerDisplayLabel(id)).card.usage = snapshot;
  }

  return drafts
    .filter(
      (draft) =>
        draft.hasModelAuth ||
        draft.card.configKeys.length > 0 ||
        Boolean(draft.card.usage) ||
        draft.card.modelCount > 0 ||
        Boolean(draft.catalogOutcome) ||
        draft.card.checkingModels,
    )
    .map((draft) => {
      const apiKeySupported = apiKeyCapabilities.get(draft.card.id);
      const presentation =
        input.providerPresentations?.[draft.card.configKey ?? draft.card.id] ??
        draft.fallbackPresentation;
      const name = presentation?.providerName;
      const icon = presentation?.providerIcon;
      return Object.assign(
        {},
        draft.card,
        name ? { displayName: name, providerName: name } : {},
        icon ? { providerIcon: icon } : {},
        draft.catalogOutcome ? { catalogStatus: draft.catalogOutcome.status } : {},
        apiKeySupported === undefined ? {} : { apiKeySupported },
      );
    })
    .toSorted((a, b) => a.displayName.localeCompare(b.displayName));
}

export type DefaultModelSelection = {
  primary: string;
  fallbacks: string[];
  runtimes?: Record<string, { id?: string; pickerRuntimes?: string[] }>;
  utilityModel: AgentModelConfig | null;
  decisionModel?: string | null;
  subagentModel?: AgentModelConfig | null;
};

export type ModelPickerEntry = ModelCatalogEntry & { selectionRef?: string };
export type ModelBehaviorConfig = {
  thinkingLevel: string | undefined;
  thinkingOverridden: boolean;
  fastMode: FastMode | undefined;
  fastModeOverridden: boolean;
};
export type DefaultsDraft = DefaultModelSelection &
  ModelBehaviorConfig & {
    runtimeEdit?: { model: string; id: string; pickerRuntimes?: string[] };
  };

export function resolveDefaultModelPresentation(
  catalog: ModelCatalogPresentation,
  configured: DefaultsDraft,
  draft: DefaultsDraft | null,
): { defaults: DefaultsDraft; configuredModels: ModelPickerEntry[] } {
  if ((catalog.retired && !draft) || catalog.modelSelectionPolicy?.restricted) {
    return {
      defaults: {
        ...configured,
        primary: catalog.modelSelectionPolicy?.defaultModel ?? "",
        fallbacks: [],
        utilityModel: null,
        decisionModel: null,
        subagentModel: undefined,
      },
      configuredModels: catalog.models.filter((model) => model.manualSelectionAllowed !== false),
    };
  }
  const defaults = draft ?? configured;
  const models = catalog.hasSnapshot ? catalog.models : null;
  const selected = new Set<string>(
    [
      defaults.primary,
      ...defaults.fallbacks,
      modelSettingPrimary(defaults.utilityModel),
      ...modelSettingFallbacks(defaults.utilityModel),
      modelSettingPrimary(defaults.subagentModel ?? null),
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  const source = models ?? [];
  const missing = new Set(selected);
  let filtered: ModelPickerEntry[] | undefined;
  for (let index = 0; index < source.length; index++) {
    const model = source[index]!;
    if (
      (model.defaultModelRuntimes?.base.available ?? model.available) === false &&
      !selected.has(modelCatalogRef(model)) &&
      !model.defaultModelRuntimes?.alternatives.some(
        (choice) => choice.available && choice.manualSelectionAllowed !== false,
      )
    ) {
      filtered ??= source.slice(0, index);
      continue;
    }
    if (missing.size > 0) {
      missing.delete(modelCatalogRef(model));
    }
    filtered?.push(model);
  }
  const selectable: ModelPickerEntry[] = filtered ?? (missing.size > 0 ? [...source] : source);
  const availability = models === null ? {} : { available: false as const };
  for (const ref of missing) {
    const { model: modelRef, profile } = splitTrailingAuthProfile(ref);
    if (profile) {
      const match = (models ?? []).find((model) => modelCatalogRef(model) === modelRef);
      if (match) {
        const {
          available: _available,
          unavailableReason: _reason,
          unavailableUntil: _until,
          supportsFastMode: _fastMode,
          supportsServiceTierRecovery: _recovery,
          serviceTiers: _tiers,
          serviceTierObservation: _observation,
          serviceTierObservations: _observations,
          runtimeChoices: _runtimes,
          defaultModelRuntimes: _defaultRuntimes,
          ...unscoped
        } = match;
        selectable.push({ ...unscoped, selectionRef: ref });
        continue;
      }
    }
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      const normalized = ref.trim().toLowerCase();
      const match = (models ?? []).find(
        (model) =>
          model.alias?.trim().toLowerCase() === normalized || model.id.trim() === ref.trim(),
      );
      selectable.push({
        ...(match ?? { provider: "", id: ref, name: ref, ...availability }),
        selectionRef: ref,
      });
      continue;
    }
    selectable.push({
      provider: ref.slice(0, slash),
      id: ref.slice(slash + 1),
      name: ref,
      ...availability,
    });
  }
  return {
    defaults,
    configuredModels: selectable,
  };
}

export function modelCatalogRef(model: ModelPickerEntry): string {
  if (model.selectionRef !== undefined) {
    return model.selectionRef;
  }
  return model.id.startsWith(`${model.provider}/`) ? model.id : `${model.provider}/${model.id}`;
}

export function readModelProviderConfig(config: Record<string, unknown> | null): {
  providers: ConfiguredModelProvider[];
  defaults: DefaultModelSelection;
} {
  const models = asRecord(config?.models);
  const providers = asRecord(models?.providers);
  const agents = asRecord(config?.agents);
  const defaults = asRecord(agents?.defaults);
  const model = readModelSetting(defaults?.model);
  const subagentModel = readModelSetting(asRecord(defaults?.subagents)?.model);
  const runtimes: NonNullable<DefaultModelSelection["runtimes"]> = {};
  for (const [key, value] of Object.entries(asRecord(defaults?.models) ?? {})) {
    const entry = asRecord(value);
    const id = normalizeOptionalAgentRuntimeId(asRecord(entry?.agentRuntime)?.id);
    const choices = entry?.pickerRuntimes;
    if (!isDefaultAgentRuntimeId(id) || Array.isArray(choices)) {
      runtimes[key] = {
        ...(!isDefaultAgentRuntimeId(id) ? { id } : {}),
        ...(Array.isArray(choices)
          ? {
              pickerRuntimes: choices.filter(
                (choice): choice is string => typeof choice === "string",
              ),
            }
          : {}),
      };
    }
  }
  return {
    providers: Object.entries(providers ?? {}).map(([key, value]) => {
      const provider = asRecord(value);
      const entry: ConfiguredModelProvider = {
        key,
        hasApiKey: provider ? Object.hasOwn(provider, "apiKey") && provider.apiKey != null : false,
        apiKeyReference: isSecretRef(provider?.apiKey),
      };
      if (typeof provider?.auth === "string") {
        entry.authMode = provider.auth;
      }
      return entry;
    }),
    defaults: {
      primary: modelSettingPrimary(model) ?? "",
      fallbacks: modelSettingFallbacks(model),
      ...(Object.keys(runtimes).length ? { runtimes } : {}),
      utilityModel: readModelSetting(defaults?.utilityModel),
      ...(typeof defaults?.decisionModel === "string"
        ? { decisionModel: defaults.decisionModel }
        : {}),
      ...(subagentModel !== null ? { subagentModel } : {}),
    },
  };
}

type ProviderOption = { id: string; displayName: string };

export function buildUnconfiguredProviderOptions(
  capabilities: NonNullable<ModelAuthStatusResult["providerCapabilities"]>[number][] | undefined,
  configuredProviderIds: Iterable<string>,
): ProviderOption[] {
  const configured = new Set(Array.from(configuredProviderIds, canonicalModelAuthProviderId));
  const options = new Map<string, ProviderOption>();
  for (const capability of capabilities ?? []) {
    const id = canonicalModelAuthProviderId(capability.provider);
    if (capability.quickApiKeySetup && id && !configured.has(id) && !options.has(id)) {
      options.set(id, { id, displayName: providerDisplayLabel(id) });
    }
  }
  return [...options.values()].toSorted((a, b) => a.displayName.localeCompare(b.displayName));
}

export type AgentUtilityOverride = {
  agentId: string;
  label: string;
  model: string | undefined;
  fallbacks: string[];
};

export function listAgentUtilityOverrides(
  configObject: Record<string, unknown> | null,
  agents: AgentsListResult["agents"],
): AgentUtilityOverride[] {
  const entryFor = agents.length > 1 ? createAgentConfigEntryLookup(configObject) : null;
  return agents.flatMap((agent) => {
    const entry = entryFor ? entryFor(agent.id) : resolveAgentConfig(configObject, agent.id).entry;
    const own = readModelSetting(entry?.utilityModel);
    const model = modelSettingPrimary(own);
    const fallbacks = modelSettingFallbacks(own);
    return model === undefined && fallbacks.length === 0
      ? []
      : [{ agentId: agent.id, label: normalizeAgentLabel(agent), model, fallbacks }];
  });
}

/** The Gateway always lists the models of these settings; `models` only describes models. */
const LISTED_MODEL_SETTING =
  /^agents\.(?:defaults|entries\.[^.]+)\.(?:model|utilityModel|imageModel|pdfModel|models)(?:\.|$)/u;

/** Configured models that the list does not cover, so its availability says nothing about them. */
function findUnlistedModelRefs(
  config: Record<string, unknown> | null,
  agentId: string,
  models: ModelCatalogEntry[],
): string[] | undefined {
  if (!config) {
    return undefined;
  }
  const { entry, defaults } = resolveAgentConfig(config, agentId);
  const aliases = new Map<unknown, string>(
    Object.entries({ ...defaults?.models, ...entry?.models }).map(([ref, model]) => [
      asRecord(model)?.alias,
      ref,
    ]),
  );
  const listed = new Set(models.flatMap((model) => [modelCatalogRef(model), model.id]));
  return collectConfiguredModelRefs({
    ...config,
    agents: { defaults, entries: { [agentId]: entry } },
  }).flatMap(({ path, value }) => {
    const { model, profile } = splitTrailingAuthProfile(value);
    const ref = aliases.get(model) ?? model;
    return !profile && (LISTED_MODEL_SETTING.test(path) || listed.has(ref)) ? [] : [ref];
  });
}

export function buildModelProviderPresentation(params: {
  configObject: Record<string, unknown> | null;
  behavior: ModelBehaviorConfig;
  catalog: ModelCatalogPresentation;
  data: Omit<
    ModelProviderCardsInput,
    "models" | "configProviders" | "pendingProviders" | "refreshFailures" | "unlistedModelRefs"
  >;
  agentsState: { agentsList: AgentsListResult | null; agentsError: string | null };
  agentId: string;
  defaultsDraft: DefaultsDraft | null;
}) {
  const { catalog, data, agentsState, agentId } = params;
  const agents = agentsState.agentsList?.agents ?? [];
  const noSelectableAgents =
    agentsState.agentsList !== null && listSelectableAgents(agents).length === 0;
  const rosterError = agentsState.agentsList ? null : agentsState.agentsError;
  const selected = agents.find((agent) => normalizeAgentId(agent.id) === agentId);
  const config = readModelProviderConfig(params.configObject);
  const configuredDefaults = { ...config.defaults, ...params.behavior };
  const { defaults, configuredModels } = resolveDefaultModelPresentation(
    catalog,
    configuredDefaults,
    params.defaultsDraft,
  );
  const cards = buildModelProviderCards({
    ...data,
    models: catalog.models,
    providerPresentations: catalog.providerPresentations,
    providerOutcomes: catalog.hasSnapshot
      ? (catalog.providerOutcomes ?? [])
      : data.providerOutcomes,
    pendingProviders: catalog.pendingProviders,
    refreshFailures: catalog.refreshFailures,
    unlistedModelRefs: findUnlistedModelRefs(params.configObject, agentId, catalog.models),
    providerUsage: data.providerUsage,
    configProviders: config.providers,
  });
  const configuredProviderIds = new Set([
    ...config.providers.map(({ key }) => key),
    ...(data.authStatus?.providers
      .filter((provider) => Boolean(provider.apiKey) || provider.profiles.length > 0)
      .map((provider) => provider.provider) ?? []),
  ]);
  return {
    configuredDefaults,
    cards,
    noSelectableAgents,
    rosterError,
    agentLabel: selected ? normalizeAgentLabel(selected) : agentId,
    values: {
      configuredModels,
      modelRequired:
        params.configObject !== null && !resolveAgentModelPrimary(params.configObject, agentId),
      defaultModels: defaults,
      decisionModels: catalog.decisionModels ?? [],
      authStatus: data.authStatus,
      automaticUtilityModel: catalog.defaultModels?.automaticUtilityModel,
      utilityOverrides: listAgentUtilityOverrides(params.configObject, agents),
      utilityRuntime: catalog.defaultModels?.utilityRuntime,
      thinkingLevel: defaults.thinkingLevel,
      thinkingOverridden: defaults.thinkingOverridden,
      fastMode: defaults.fastMode,
      fastModeOverridden: defaults.fastModeOverridden,
      unconfiguredProviders: buildUnconfiguredProviderOptions(
        data.authStatus?.providerCapabilities,
        configuredProviderIds,
      ),
    },
  };
}
