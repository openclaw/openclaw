import { listAgentEntries, resolveSessionAgentId } from "../agents/agent-scope.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../agents/model-selection-config.js";
import { buildStatusReply } from "../auto-reply/reply/commands-status.js";
import type { CommandContext } from "../auto-reply/reply/commands-types.js";
import { resolveDefaultModel } from "../auto-reply/reply/directive-handling.defaults.js";
import { resolveCurrentDirectiveLevels } from "../auto-reply/reply/directive-handling.levels.js";
import { createModelSelectionState } from "../auto-reply/reply/model-selection.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import { getRuntimeConfig } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../gateway/session-utils-store-worker.js";
import {
  resolveDirectStoredModelOverride,
  resolveStoredModelOverrideAsync,
} from "../sessions/stored-model-overrides.js";
import { resolveStatusChannelModel } from "../status/status-text.js";

export type ResolveDirectStatusReplyForSessionParams = {
  cfg: OpenClawConfig;
  sessionKey: string;
  modelParentSessionKey?: string;
  channel: string;
  senderId?: string;
  senderIsOwner: boolean;
  isAuthorizedSender: boolean;
  isGroup: boolean;
  defaultGroupActivation: () => "always" | "mention";
};

export async function resolveDirectStatusReplyForSessionCore(
  params: ResolveDirectStatusReplyForSessionParams,
): Promise<ReplyPayload | undefined> {
  const requestedSessionKey = params.sessionKey.trim();
  if (!requestedSessionKey) {
    return undefined;
  }

  const statusLoaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg: getRuntimeConfig(),
    key: requestedSessionKey,
  });
  const statusCfg = statusLoaded.cfg ?? params.cfg;
  const statusSessionKey = statusLoaded.canonicalKey;
  const statusEntry = statusLoaded.entry;
  const statusAgentId = resolveSessionAgentId({
    sessionKey: statusSessionKey,
    config: statusCfg,
  });
  const agentCfg = statusCfg.agents?.defaults;
  const agentEntry = listAgentEntries(statusCfg).find(
    (entry) => entry.id?.trim().toLowerCase() === statusAgentId,
  );
  const { defaultProvider, defaultModel } = resolveDefaultModel({
    cfg: statusCfg,
    agentId: statusAgentId,
  });
  const channelModel = resolveStatusChannelModel({
    cfg: statusCfg,
    agentId: statusAgentId,
    statusChannel: params.channel,
    senderId: params.senderId,
    sessionEntry: statusEntry,
    sessionKey: statusSessionKey,
    defaultProvider,
  });
  const selectionStore = { ...statusLoaded.store };
  const modelParentSessionKey = statusEntry?.parentSessionKey ?? params.modelParentSessionKey;
  const overrideParams = {
    sessionEntry: statusEntry,
    defaultProvider: statusEntry?.modelProvider?.trim() || defaultProvider,
    allowPluginNormalization: false,
  };
  const directSelection = resolveDirectStoredModelOverride(overrideParams);
  const inheritedSelection =
    params.modelParentSessionKey && !directSelection
      ? await resolveStoredModelOverrideAsync({
          ...overrideParams,
          defaultProvider,
          sessionStore: selectionStore,
          sessionKey: statusSessionKey,
          parentSessionKey: modelParentSessionKey,
          loadSessionEntry: async (key) => {
            if (resolveSessionAgentId({ sessionKey: key, config: statusCfg }) !== statusAgentId) {
              return undefined;
            }
            if (!selectionStore[key]) {
              const loaded = await loadGatewaySessionEntryReadOnlyInWorker({ cfg: statusCfg, key });
              if (loaded.entry) {
                selectionStore[key] = loaded.entry;
              }
            }
            return selectionStore[key];
          },
        })
      : undefined;
  const selection = inheritedSelection ?? channelModel ?? directSelection;
  const selectedProvider =
    selection?.provider || (!defaultModel && statusEntry?.modelProvider?.trim()) || defaultProvider;
  const selectedModel = selection?.model || defaultModel || statusEntry?.model?.trim();
  if (!selectedModel) {
    return { text: NO_MODEL_CONFIGURED_MESSAGE };
  }
  const selectionEntry = statusEntry ? structuredClone(statusEntry) : undefined;
  if (selectionEntry) {
    selectionStore[statusSessionKey] = selectionEntry;
  }
  const modelState = await createModelSelectionState({
    cfg: statusCfg,
    agentId: statusAgentId,
    agentCfg,
    sessionEntry: selectionEntry,
    sessionStore: selectionStore,
    sessionKey: statusSessionKey,
    parentSessionKey: modelParentSessionKey,
    defaultProvider,
    defaultModel,
    provider: selectedProvider,
    model: selectedModel,
    hasModelDirective: false,
  });
  const {
    currentThinkLevel,
    currentFastMode,
    currentVerboseLevel,
    currentReasoningLevel,
    currentElevatedLevel,
  } = await resolveCurrentDirectiveLevels({
    sessionEntry: statusEntry,
    agentEntry,
    agentCfg,
    resolveDefaultThinkingLevel: () => modelState.resolveDefaultThinkingLevel(),
  });
  const thinkingCatalog = await modelState.resolveThinkingCatalog();
  let resolvedReasoningLevel = currentReasoningLevel;
  const hasAgentReasoningDefault =
    (agentEntry?.reasoningDefault !== undefined && agentEntry.reasoningDefault !== null) ||
    (agentCfg?.reasoningDefault !== undefined && agentCfg.reasoningDefault !== null);
  const sessionReasoningExplicitlySet =
    statusEntry?.reasoningLevel !== undefined && statusEntry.reasoningLevel !== null;
  const canUseReasoningState = params.senderIsOwner || params.isAuthorizedSender;
  if (!canUseReasoningState && (sessionReasoningExplicitlySet || hasAgentReasoningDefault)) {
    resolvedReasoningLevel = "off";
  }
  const reasoningExplicitlySet = sessionReasoningExplicitlySet || hasAgentReasoningDefault;
  if (!reasoningExplicitlySet && resolvedReasoningLevel === "off" && currentThinkLevel === "off") {
    resolvedReasoningLevel = await modelState.resolveDefaultReasoningLevel();
  }

  const command: CommandContext = {
    surface: params.channel,
    channel: params.channel,
    ownerList: [],
    senderIsOwner: params.senderIsOwner,
    isAuthorizedSender: params.isAuthorizedSender,
    senderId: params.senderId,
    rawBodyNormalized: "/status",
    commandBodyNormalized: "/status",
  };

  return await buildStatusReply({
    ctx: { InputProvenance: { kind: "external_user" } },
    cfg: statusCfg,
    agentId: statusAgentId,
    command,
    sessionEntry: statusEntry,
    sessionKey: statusSessionKey,
    parentSessionKey: statusEntry?.parentSessionKey,
    sessionScope: statusCfg.session?.scope,
    storePath: statusLoaded.storePath,
    provider: selectedProvider,
    model: selectedModel,
    contextTokens: statusEntry?.contextTokens ?? 0,
    thinkingCatalog,
    resolvedThinkLevel: currentThinkLevel,
    thinkingExplicit: statusEntry?.thinkingLevel !== undefined,
    resolvedFastMode: currentFastMode,
    resolvedVerboseLevel: currentVerboseLevel ?? "off",
    resolvedReasoningLevel,
    resolvedElevatedLevel: currentElevatedLevel,
    resolveDefaultThinkingLevel: () => modelState.resolveDefaultThinkingLevel(),
    isGroup: params.isGroup,
    defaultGroupActivation: params.defaultGroupActivation,
  });
}
