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
  chatModelKey,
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
  resolveThinkingDisplayProfile,
  resolveThinkingProfileForSession,
  type ChatThinkingTarget,
  resolveChatThinkingSelectState,
} from "../../lib/chat/thinking.ts";
import type { ChatModelCatalogState } from "../../lib/model-catalog-store.ts";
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

function resolveDraftThinkingControls(
  params: Parameters<typeof resolveDraftDefaultModelTarget>[0] & {
    selectedTarget: DraftModelTarget | null;
    selection: { thinkingLevel?: string; agentRuntime?: string };
    recoverEffortLevels?: boolean;
  },
) {
  const { agent, defaults, modelSelectionPolicy: policy, selectedTarget, selection } = params;
  const defaultTarget = resolveDraftDefaultModelTarget(params);
  const thinkingArgs = [
    resolveDraftThinkingTarget(defaultTarget, policy?.restricted ? undefined : agent),
    policy?.restricted ? undefined : defaults,
    params.catalog,
  ] as const;
  const submissionProfile = resolveThinkingProfileForSession(...thinkingArgs);
  const thinkingProfile = params.recoverEffortLevels
    ? resolveThinkingDisplayProfile(...thinkingArgs)
    : submissionProfile;
  const thinkingSession = resolveDraftThinkingTarget(selectedTarget, undefined, selection);
  const thinkingDefaults = {
    modelProvider: defaultTarget?.provider ?? null,
    model: defaultTarget?.model ?? null,
    contextTokens: policy?.restricted ? null : (defaults?.contextTokens ?? null),
    agentRuntime: thinkingProfile?.agentRuntime,
    thinkingLevels: thinkingProfile?.thinkingLevels,
    thinkingDefault: thinkingProfile?.thinkingDefault,
  };
  return { submissionProfile, thinkingProfile, thinkingSession, thinkingDefaults };
}

export function resolveDraftModelControls(params: {
  model: string;
  selection: DraftModelControlSelection;
  metadata: NewSessionModelMetadata;
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
  recoverEffortLevels?: boolean;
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
  const { submissionProfile, thinkingProfile, thinkingSession, thinkingDefaults } =
    resolveDraftThinkingControls({
      agent,
      defaults,
      catalog: metadata.catalog,
      modelSelectionPolicy: policy,
      selectedTarget,
      selection,
      recoverEffortLevels: params.recoverEffortLevels,
    });
  const offersReset = (profile: typeof thinkingDefaults) =>
    resolveChatThinkingSelectState({
      catalog: metadata.catalog,
      defaults: profile,
      session: thinkingSession,
      sessionKey: "",
      sessionsResult: null,
    }).options.some((option) => !option.value);
  const keepThinkingReset =
    (thinkingProfile?.thinkingLevels !== submissionProfile?.thinkingLevels ||
      thinkingProfile?.thinkingDefault !== submissionProfile?.thinkingDefault) &&
    !offersReset(thinkingDefaults) &&
    offersReset({
      ...thinkingDefaults,
      agentRuntime: submissionProfile?.agentRuntime,
      thinkingLevels: submissionProfile?.thinkingLevels,
      thinkingDefault: submissionProfile?.thinkingDefault,
    });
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
      ...thinkingDefaults,
      ...(keepThinkingReset ? { keepThinkingReset } : {}),
    },
    thinkingSession,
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

export function isDraftModelListed(
  model: string,
  catalog: ModelCatalogEntry[],
  agentRuntime?: string,
): boolean {
  const entry = resolveDraftModelTarget(model, undefined, catalog, agentRuntime)?.entry;
  return (
    entry !== undefined &&
    entry.available !== false &&
    entry.manualSelectionAllowed !== false &&
    chatModelKey(entry) === chatModelKey(model)
  );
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
  agentRuntime?: string;
  thinkingLevel: string;
  fastMode?: FastMode;
  modelSwitch?: boolean;
  agent?: GatewayAgentRow;
  defaults?: SessionsListResult["defaults"];
  catalog: ModelCatalogEntry[];
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
  recoverEffortLevels?: boolean;
  refreshFailed?: boolean;
  pendingProviders?: readonly string[];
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
    if (params.linkedModel || (params.agentRuntime && params.agentRuntime !== "openclaw")) {
      return {
        model: requestedModel,
        agentRuntime: params.agentRuntime,
        thinkingLevel: params.thinkingLevel,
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
  const thinkingArgs = [
    resolveDraftThinkingTarget(selectedTarget ?? defaultTarget, selected ? undefined : agent, {
      agentRuntime: params.agentRuntime,
    }),
    selected ? undefined : defaults,
    params.catalog,
  ] as const;
  const normalizedThinking = normalizeThinkingOptionValue(params.thinkingLevel);
  const matches = (level: { id: string }) =>
    normalizeThinkingOptionValue(level.id) === normalizedThinking;
  const display = params.recoverEffortLevels
    ? resolveThinkingDisplayProfile(...thinkingArgs)
    : undefined;
  const incomplete =
    !targetEntry ||
    params.refreshFailed ||
    params.pendingProviders?.some((pending) => normalizeChatModelProviderId(pending) === provider);
  const { thinkingSession, thinkingDefaults } = resolveDraftThinkingControls({
    ...params,
    selectedTarget,
    selection: { agentRuntime: params.agentRuntime },
  });
  const visible = resolveChatThinkingSelectState({
    catalog: params.catalog,
    defaults: thinkingDefaults,
    session: thinkingSession,
    sessionKey: "",
    sessionsResult: null,
  }).options.map((option) => option.value);
  const provisional =
    incomplete &&
    display?.thinkingLevels?.some((level) => level.fallback) &&
    visible.every((value) => !value || value === "ultra");
  const { model, modelProvider, agentRuntime } = thinkingArgs[0];
  const listed = resolveThinkingDisplayProfile(
    { model, modelProvider, agentRuntime },
    undefined,
    params.catalog,
  )?.thinkingLevels;
  const recovered =
    params.recoverEffortLevels &&
    (provisional ||
      (visible.includes(normalizedThinking) &&
        listed?.some((level) => !level.fallback && matches(level))));
  const supported = resolveThinkingProfileForSession(...thinkingArgs)?.thinkingLevels?.some(
    matches,
  );
  if (!recovered && (targetEntry?.reasoning === false || supported === false)) {
    return { ...selection, thinkingLevel: "", repaired: true };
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
