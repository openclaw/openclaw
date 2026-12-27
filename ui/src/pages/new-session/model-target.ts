import type { ChatAccountSelection } from "@openclaw/gateway-protocol";
import type {
  CyberAccessProgram,
  FastMode,
  GatewayAgentRow,
  ModelCatalogEntry,
  ModelCatalogResult,
  SessionsListResult,
} from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { resolveDaybreakModelSwitch } from "../../lib/chat/daybreak-access-program.ts";
import {
  buildQualifiedChatModelValue,
  normalizeChatModelProviderId,
  resolvePreferredServerChatModelValue,
} from "../../lib/chat/model-ref.ts";
import {
  chatModelUnavailableMessage,
  isChatFastModeProviderSupported,
  resolveChatModelEntry,
} from "../../lib/chat/model-select-state.ts";
import {
  normalizeThinkingOptionValue,
  resolveThinkingProfileForSession,
  type ChatThinkingTarget,
} from "../../lib/chat/thinking.ts";
import type { ChatModelCatalogState } from "../../lib/model-catalog-store.ts";
import { resolveModelRuntimeEntry } from "../../lib/model-runtime-choice.ts";
import { draftCloudProfileSupportsExecutionMode, type DraftCloudProfile } from "./discovery.ts";

registerNewSessionSetupEnglish();
registerModelControlsEnglish();

type DraftModelTarget = {
  entry?: ModelCatalogEntry;
  model: string;
  provider: string | null;
};

export type NewSessionModelMetadata = ChatModelCatalogState & {
  catalog: ModelCatalogEntry[];
  accountSelection?: ChatAccountSelection;
  displayOnly?: boolean;
};

export function createEmptyDraftModelMetadata(): NewSessionModelMetadata {
  return { catalog: [], hasSnapshot: false, status: "idle" };
}

type DraftModelControlSelection = {
  agentRuntime?: string;
  contextWindow: string;
  thinkingLevel: string;
  fastMode?: FastMode;
};

function resolveDraftInheritedRuntime(
  target: DraftModelTarget | null,
  agent?: GatewayAgentRow,
  defaults?: SessionsListResult["defaults"],
) {
  const model = target?.model ?? agent?.model?.primary;
  const matchingDefaults =
    defaults?.model === model && defaults?.modelProvider === (target?.provider ?? undefined)
      ? defaults
      : undefined;
  return {
    matchingDefaults,
    agentRuntime:
      agent?.agentRuntime ?? matchingDefaults?.agentRuntime ?? target?.entry?.agentRuntime,
  };
}

function hasDraftRuntimeRow(
  entry: ModelCatalogEntry | undefined,
  runtime: string | undefined,
): boolean {
  if (!entry) {
    return false;
  }
  if (!runtime || runtime === "auto" || runtime === "default") {
    return true;
  }
  return (
    (!entry.agentRuntime?.id && !entry.runtimeChoices?.length) ||
    resolveModelRuntimeEntry(entry, runtime) !== undefined
  );
}

export function isDraftCatalogAnswered(
  metadata: NewSessionModelMetadata,
  target: DraftModelTarget | null,
  agent?: GatewayAgentRow,
  defaults?: SessionsListResult["defaults"],
): boolean {
  const pending = metadata.pendingProviders ?? [];
  if (!metadata.hasSnapshot || metadata.displayOnly) {
    return false;
  }
  if (!metadata.catalog.length && (metadata.refreshFailed || pending.length)) {
    return false;
  }
  const runtime = resolveDraftInheritedRuntime(target, agent, defaults).agentRuntime?.id;
  if (!target || hasDraftRuntimeRow(target.entry, runtime)) {
    return true;
  }
  return (
    !metadata.refreshFailed &&
    !pending.some((provider) => normalizeChatModelProviderId(provider) === target.provider)
  );
}

export function resolveDraftDefaultModelTarget(params: {
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
  catalog: ModelCatalogEntry[];
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
}) {
  const { agent, defaults, catalog, modelSelectionPolicy: policy } = params;
  const model = policy?.restricted
    ? policy.defaultModel
    : (agent?.model?.primary ?? defaults?.model);
  const provider =
    policy?.restricted || agent?.model?.primary ? undefined : defaults?.modelProvider;
  if (provider && model && !model.includes("/")) {
    return resolveDraftModelTarget(
      buildQualifiedChatModelValue(model, provider),
      undefined,
      catalog,
    );
  }
  return resolveDraftModelTarget(model, provider, catalog);
}

export function resolveDraftAccessProgram(
  params: Parameters<typeof resolveDraftDefaultModelTarget>[0] & {
    model: string;
    agentRuntime?: string;
    requested?: CyberAccessProgram;
  },
) {
  const target =
    resolveDraftModelTarget(params.model, undefined, params.catalog, params.agentRuntime) ??
    resolveDraftDefaultModelTarget(params);
  const selected = params.requested ?? target?.entry?.cyberAccessProgramDefault;
  const programs = target?.entry?.availableAccessPrograms?.cyber;
  return resolveDaybreakModelSwitch(programs, selected, selected) ?? selected;
}

export function resolveDraftModelControls(params: {
  model: string;
  selection: DraftModelControlSelection;
  metadata: NewSessionModelMetadata;
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
}) {
  const { model, selection, metadata, agent, defaults } = params;
  const policy = metadata.modelSelectionPolicy;
  const agentDefaultModel = policy?.restricted
    ? (policy.defaultModel ?? undefined)
    : agent?.model?.primary;
  const defaultTarget = resolveDraftDefaultModelTarget({
    agent,
    defaults,
    catalog: metadata.catalog,
    modelSelectionPolicy: policy,
  });
  const selectedTarget = resolveDraftModelTarget(
    model,
    undefined,
    metadata.catalog,
    selection.agentRuntime,
  );
  const entry = selectedTarget?.entry ?? defaultTarget?.entry;
  const contextWindow = selection.contextWindow || entry?.contextWindowDefault;
  const inherited = resolveDraftInheritedThinking(
    defaultTarget,
    metadata.catalog,
    isDraftCatalogAnswered(
      metadata,
      defaultTarget,
      policy?.restricted ? undefined : agent,
      policy?.restricted ? undefined : defaults,
    ),
    policy?.restricted ? undefined : agent,
    policy?.restricted ? undefined : defaults,
  );
  const thinkingProfile = resolveThinkingProfileForSession(
    inherited.session,
    inherited.defaults,
    metadata.catalog,
  );
  const modelCatalogState: ChatModelCatalogState = {
    hasSnapshot: agent !== undefined && metadata.hasSnapshot,
    initialized: !metadata.retired && (metadata.initialized ?? metadata.hasSnapshot),
    refreshFailed: metadata.refreshFailed,
    pendingProviders: metadata.pendingProviders,
    modelSelectionPolicy: policy,
    retired: metadata.retired,
    status: !agent && metadata.status !== "error" ? "loading" : metadata.status,
  };
  return {
    defaultTarget,
    agentDefaultModel,
    modelCatalogState,
    contextWindowTarget:
      entry?.contextWindows && contextWindow
        ? {
            contextWindow,
            contextWindows: entry.contextWindows,
            ...(entry.contextWindowDefault
              ? { contextWindowDefault: entry.contextWindowDefault }
              : {}),
          }
        : undefined,
    fastModeTarget: {
      agentRuntime: entry?.agentRuntime,
      model: selectedTarget?.model ?? defaultTarget?.model,
      modelProvider: selectedTarget?.provider ?? defaultTarget?.provider ?? undefined,
      fastMode: selection.fastMode,
      effectiveFastMode: selection.fastMode ?? entry?.effectiveFastMode,
    },
    thinkingDefaults: {
      modelProvider: defaultTarget?.provider ?? null,
      model: defaultTarget?.model ?? null,
      contextTokens: policy?.restricted ? null : (defaults?.contextTokens ?? null),
      agentRuntime: thinkingProfile?.agentRuntime ?? inherited.session.agentRuntime,
      thinkingLevels: thinkingProfile?.thinkingLevels,
      thinkingDefault: thinkingProfile?.thinkingDefault,
    },
    thinkingSession: resolveDraftThinkingTarget(selectedTarget, undefined, selection),
  };
}

function resolveDraftThinkingTarget(
  target: DraftModelTarget | null,
  agent?: GatewayAgentRow,
  selection?: { thinkingLevel?: string; agentRuntime?: string },
): ChatThinkingTarget {
  const runtimeEntry = selection?.agentRuntime ? target?.entry : undefined;
  return {
    model: target?.model ?? agent?.model?.primary,
    modelProvider: target?.provider ?? undefined,
    agentRuntime: agent?.agentRuntime ?? target?.entry?.agentRuntime,
    thinkingLevels: agent?.thinkingLevels ?? runtimeEntry?.thinkingLevels,
    thinkingOptions: agent?.thinkingOptions,
    thinkingDefault: agent?.thinkingDefault ?? runtimeEntry?.thinkingDefault,
    thinkingLevel: selection?.thinkingLevel || undefined,
  };
}

function resolveDraftInheritedThinking(
  target: DraftModelTarget | null,
  catalog: ModelCatalogEntry[],
  catalogAnswered: boolean,
  agent?: GatewayAgentRow,
  defaults?: SessionsListResult["defaults"],
) {
  const roster = resolveDraftThinkingTarget(target, agent);
  if (!catalogAnswered) {
    return { session: roster, defaults };
  }
  const { matchingDefaults, agentRuntime } = resolveDraftInheritedRuntime(target, agent, defaults);
  const row = resolveThinkingProfileForSession(
    {
      model: roster.model,
      modelProvider: roster.modelProvider,
      agentRuntime,
    },
    undefined,
    catalog,
  );
  if (!row?.thinkingLevels) {
    return {
      session: { model: roster.model, modelProvider: roster.modelProvider, agentRuntime },
      defaults: undefined,
    };
  }
  const rosterDefault = agent?.thinkingDefault ?? matchingDefaults?.thinkingDefault;
  const confirmed = row.thinkingLevels.some(
    (level) => !level.fallback && level.id === rosterDefault,
  );
  return {
    session: {
      ...roster,
      agentRuntime,
      thinkingLevels: row.thinkingLevels,
      thinkingOptions: undefined,
      thinkingDefault: confirmed ? rosterDefault : row.thinkingDefault,
    },
    defaults: undefined,
  };
}

export function resolveDraftModelTarget(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalog: ModelCatalogEntry[],
  agentRuntime?: string,
): DraftModelTarget | null {
  const value = resolvePreferredServerChatModelValue(model, provider, catalog);
  if (!value) {
    return null;
  }
  const separator = value.indexOf("/");
  const modelId = separator > 0 ? value.slice(separator + 1) : value;
  const providerId = normalizeChatModelProviderId(
    separator > 0 ? value.slice(0, separator) : (provider ?? ""),
  );
  const qualified = providerId ? `${providerId}/${modelId}` : modelId;
  const entry = resolveChatModelEntry(qualified, catalog, agentRuntime);
  return {
    entry,
    model: entry?.id ?? modelId,
    provider: providerId || null,
  };
}

export function isDraftAccountModelAvailable(
  account: { model: string; provider: string },
  catalog: ModelCatalogEntry[],
  agentRuntime?: string,
): boolean {
  const target = resolveDraftModelTarget(account.model, undefined, catalog, agentRuntime);
  return (
    target?.entry?.available === true &&
    target.entry.manualSelectionAllowed !== false &&
    target.provider === account.provider
  );
}

export function resolveDraftModelSelectionBlockedReason(params: {
  model: string;
  agentRuntime?: string;
  metadata: NewSessionModelMetadata;
  agent?: GatewayAgentRow;
  initialModelPending: boolean;
  accountSelected: boolean;
  accountReady: boolean;
  metadataPending: boolean;
}): string | undefined {
  const { metadata, model, agentRuntime } = params;
  if (
    metadata.retired ||
    params.initialModelPending ||
    (!metadata.hasSnapshot && Boolean(model || agentRuntime))
  ) {
    return t("chat.modelControls.modelsUnavailable");
  }
  if (
    metadata.modelSelectionPolicy?.restricted &&
    !model &&
    !metadata.modelSelectionPolicy.defaultModel
  ) {
    return t(
      metadata.catalog.length
        ? "chat.modelControls.selectionRequired"
        : "chat.modelControls.noPermittedModels",
    );
  }
  const entry =
    model || agentRuntime
      ? resolveDraftModelTarget(model, undefined, metadata.catalog, agentRuntime)?.entry
      : resolveDraftDefaultModelTarget({
          agent: params.agent,
          catalog: metadata.catalog,
          modelSelectionPolicy: metadata.modelSelectionPolicy,
        })?.entry;
  if (agentRuntime && metadata.hasSnapshot && !entry) {
    return t("chat.modelControls.modelsUnavailable");
  }
  if (model && entry?.manualSelectionAllowed === false) {
    return t("chat.modelControls.modelsUnavailable");
  }
  const unavailable =
    metadata.hasSnapshot && metadata.status !== "offline" && entry?.available === false
      ? chatModelUnavailableMessage(entry.unavailableReason)
      : undefined;
  if (agentRuntime && entry?.available === false) {
    return unavailable ?? t("chat.modelControls.modelsUnavailable");
  }
  if (params.accountSelected) {
    if (metadata.status === "error") {
      return t("chat.modelControls.modelsUnavailable");
    }
    if (params.metadataPending || !metadata.hasSnapshot) {
      return t("chat.modelControls.modelsUnavailable");
    }
    if (!params.accountReady) {
      return unavailable ?? t("chat.modelControls.modelsUnavailable");
    }
  }
  return unavailable;
}

export function resolveDraftAgentRuntime(params: {
  model: string;
  agentRuntime?: string;
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
  catalog: ModelCatalogEntry[];
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
  retired?: boolean;
}): ModelCatalogEntry["agentRuntime"] {
  if (params.retired) {
    return undefined;
  }
  const policy = params.modelSelectionPolicy;
  const model = params.model || (policy?.restricted ? (policy.defaultModel ?? "") : "");
  let runtime: ModelCatalogEntry["agentRuntime"];
  if (model) {
    runtime = resolveDraftModelTarget(model, undefined, params.catalog, params.agentRuntime)?.entry
      ?.agentRuntime;
  } else if (!policy?.restricted) {
    const target = resolveDraftDefaultModelTarget(params);
    runtime =
      target?.entry?.agentRuntime ?? params.agent?.agentRuntime ?? params.defaults?.agentRuntime;
  }
  const runtimeId = runtime?.id.trim();
  if (!runtime || !runtimeId || runtimeId === "auto" || runtimeId === "default") {
    return undefined;
  }
  return runtimeId === runtime.id ? runtime : { ...runtime, id: runtimeId };
}

export function reconcileDraftModelSelection(params: {
  model: string;
  linkedModel?: string;
  keepUnlisted?: boolean;
  agentRuntime?: string;
  thinkingLevel: string;
  fastMode?: FastMode;
  modelSwitch?: boolean;
  confirmedThinkingOnly?: boolean;
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
  catalog: ModelCatalogEntry[];
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
}): {
  model: string;
  agentRuntime?: string;
  thinkingLevel: string;
  fastMode?: FastMode;
  repaired: boolean;
} {
  const requestedModel = params.model.trim();
  const selectedTarget = requestedModel
    ? resolveDraftModelTarget(requestedModel, undefined, params.catalog, params.agentRuntime)
    : null;
  if (
    requestedModel &&
    (!selectedTarget?.entry ||
      selectedTarget.entry.available === false ||
      selectedTarget.entry.manualSelectionAllowed === false)
  ) {
    if (
      params.linkedModel ||
      (params.keepUnlisted && !selectedTarget?.entry) ||
      (params.agentRuntime && params.agentRuntime !== "openclaw")
    ) {
      return {
        model: requestedModel,
        agentRuntime: params.agentRuntime,
        thinkingLevel: params.confirmedThinkingOnly ? "" : params.thinkingLevel,
        fastMode: params.fastMode,
        repaired: false,
      };
    }
    return { model: "", thinkingLevel: "", repaired: true };
  }
  const selected = selectedTarget?.entry
    ? buildQualifiedChatModelValue(selectedTarget.entry.id, selectedTarget.entry.provider)
    : "";
  const policy = params.modelSelectionPolicy;
  const agent = policy?.restricted ? undefined : params.agent;
  const defaults = policy?.restricted ? undefined : params.defaults;
  const defaultTarget = selected ? null : resolveDraftDefaultModelTarget(params);
  const provider = (selectedTarget ?? defaultTarget)?.provider;
  const targetEntry = selectedTarget?.entry ?? defaultTarget?.entry;
  const fastMode =
    (targetEntry?.supportsFastMode ?? (!provider || isChatFastModeProviderSupported(provider))) &&
    !(
      params.modelSwitch &&
      params.fastMode === "ultrafast" &&
      targetEntry?.serviceTiers?.includes("ultrafast") === false
    )
      ? params.fastMode
      : undefined;
  const selection = {
    model: selected,
    ...(selected && params.agentRuntime ? { agentRuntime: params.agentRuntime } : {}),
    fastMode,
  };
  const repaired = fastMode !== params.fastMode;
  if (!params.thinkingLevel) {
    return { ...selection, thinkingLevel: "", repaired };
  }
  const inherited = selected
    ? undefined
    : resolveDraftInheritedThinking(
        defaultTarget,
        params.catalog,
        Boolean(params.confirmedThinkingOnly),
        agent,
        defaults,
      );
  const thinkingProfile = resolveThinkingProfileForSession(
    inherited?.session ??
      resolveDraftThinkingTarget(selectedTarget, undefined, {
        agentRuntime: params.agentRuntime,
      }),
    inherited?.defaults,
    params.catalog,
  );
  const authoritativeLevels = thinkingProfile?.thinkingLevels;
  const normalizedThinking = normalizeThinkingOptionValue(params.thinkingLevel);
  const supported = authoritativeLevels?.some(
    (level) =>
      !(params.confirmedThinkingOnly && level.fallback) &&
      normalizeThinkingOptionValue(level.id) === normalizedThinking,
  );
  const rejected =
    authoritativeLevels !== undefined || params.confirmedThinkingOnly
      ? !supported
      : targetEntry?.reasoning === false;
  if (rejected) {
    return { ...selection, thinkingLevel: "", repaired };
  }
  return {
    ...selection,
    thinkingLevel: params.thinkingLevel,
    repaired,
  };
}

export function resolveDraftDevicePlacementUnsupportedReason(
  runtime: ReturnType<typeof resolveDraftAgentRuntime>,
): string | undefined {
  return runtime && !runtime.devicePlacement ? t("newSession.deviceRuntimeUnsupported") : undefined;
}

export function resolveDraftCloudRuntimeUnsupportedReason(
  runtime: ReturnType<typeof resolveDraftAgentRuntime>,
  profile?: DraftCloudProfile,
): string | undefined {
  if (runtime?.cloudPlacementSupported === false) {
    return t("newSession.cloudRuntimeUnsupported", { runtime: runtime.id });
  }
  if (runtime?.id === "openclaw" && profile?.inference === "worker") {
    return t("newSession.cloudProfileWorkerInferenceUnsupported");
  }
  return runtime &&
    profile &&
    runtime.cloudPlacementExecutionMode &&
    !draftCloudProfileSupportsExecutionMode(profile, runtime.cloudPlacementExecutionMode)
    ? t("newSession.cloudProfileRuntimeUnsupported", { runtime: runtime.id })
    : undefined;
}
