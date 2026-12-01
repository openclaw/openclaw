import type {
  GatewayAgentRow,
  GatewaySessionRow,
  ModelAuthStatusResult,
  ModelCatalogResult,
} from "../../api/types.ts";
import type { UiSettings } from "../../app/settings-contract.ts";
import { t } from "../../i18n/index.ts";
import {
  chatModelUnavailableMessage,
  hasChatModelCatalogSelection,
  hasNoConnectedChatModel,
  resolveChatModelOverrideValue,
  resolveChatModelUnavailableReason,
  selectedChatModelSupportsNativeAudio,
} from "../../lib/chat/model-select-state.ts";
import type { ChatModelCatalogState } from "../../lib/model-catalog-store.ts";
import type { ChatComposerDisabledBanner } from "./components/chat-composer-types.ts";

type ChatModelSetupState = {
  catalog: boolean;
  connected: boolean;
  selectedAgent: GatewayAgentRow | undefined;
  modelCatalogState: ChatModelCatalogState;
  modelAuthStatusResult?: ModelAuthStatusResult | null;
  chatModelCatalog?: ModelCatalogResult["models"];
  activeSession?: GatewaySessionRow;
};

export function resolveChatModelSetup(
  state: ChatModelSetupState &
    Pick<
      Parameters<typeof resolveChatModelOverrideValue>[0],
      "chatModelCatalog" | "modelOverrides" | "sessionKey" | "sessionsResult"
    > & { onSetup: () => void; onOpenModels: (provider?: string) => void },
) {
  const policy = state.modelCatalogState.modelSelectionPolicy;
  const model = policy?.restricted
    ? resolveChatModelOverrideValue(state) || policy.defaultModel
    : state.modelCatalogState.initialized === false
      ? undefined
      : (state.activeSession?.model ?? state.selectedAgent?.model?.primary);
  const modelSetupRequired = requiresChatModelSetup(state);
  const provider = policy?.restricted ? undefined : state.activeSession?.modelProvider;
  const agentRuntime = policy?.restricted ? undefined : state.activeSession?.agentRuntime?.id;
  const catalog = state.chatModelCatalog;
  const onSetup = state.onSetup;
  const retired = state.modelCatalogState.retired === true;
  const inference =
    state.activeSession?.placement?.state === "active"
      ? state.activeSession.placement.inference
      : undefined;
  let modelUnavailableBanner: ChatComposerDisabledBanner | undefined;
  if (retired) {
    modelUnavailableBanner =
      state.modelCatalogState.status === "error"
        ? { kind: "above-composer", text: t("chat.modelControls.modelsUnavailable") }
        : undefined;
  } else if (
    policy?.restricted &&
    policy.defaultModel === null &&
    !hasChatModelCatalogSelection(model, provider, catalog)
  ) {
    modelUnavailableBanner = {
      kind: "above-composer",
      text: t(
        catalog.some((entry) => entry.manualSelectionAllowed !== false)
          ? "chat.modelControls.selectionRequired"
          : "chat.modelControls.noPermittedModels",
      ),
    };
  } else {
    const reason = resolveChatModelUnavailableReason(model, provider, catalog, agentRuntime);
    const message = chatModelUnavailableMessage(reason, inference);
    modelUnavailableBanner = !message
      ? undefined
      : reason === "auth-failed"
        ? // A rejected sign-in is fixed under Models, the same action its failed reply offers.
          {
            kind: "above-composer",
            text: message,
            actionLabel: t("chat.recovery.openModels"),
            onAction: () => state.onOpenModels(provider),
          }
        : createChatModelSetupBanner(onSetup, message);
  }
  return {
    modelSetupRequired,
    modelUnavailableBanner,
    supportsNativeAudioInput:
      !state.catalog &&
      selectedChatModelSupportsNativeAudio(
        {
          ...state,
          agentDefaultModel: state.selectedAgent?.model?.primary,
          catalogRetired: retired,
          catalogInitialized: state.modelCatalogState.initialized,
          modelSelectionPolicy: policy,
        },
        state.activeSession?.agentRuntime?.id,
      ),
    requiredReason: modelSetupRequired
      ? t("modelSetup.required.body")
      : retired
        ? t("chat.modelControls.modelsUnavailable")
        : modelUnavailableBanner?.text,
  };
}

export function chatComposerMicrophonePreferences({
  composerMicrophoneMode,
  composerMicrophoneGesture,
  realtimeTalkInputDeviceId,
}: UiSettings) {
  return { composerMicrophoneMode, composerMicrophoneGesture, realtimeTalkInputDeviceId };
}

export function requiresChatModelSetup(state: ChatModelSetupState): boolean {
  if (
    state.catalog ||
    state.modelCatalogState.retired ||
    state.modelCatalogState.initialized === false ||
    state.modelCatalogState.status !== "ready" ||
    state.modelCatalogState.pendingProviders?.length ||
    (state.activeSession?.placement?.state === "active" &&
      state.activeSession.placement.inference === "worker") ||
    state.modelCatalogState.modelSelectionPolicy?.restricted ||
    !state.connected ||
    !state.selectedAgent
  ) {
    return false;
  }
  return (
    !state.selectedAgent.model?.primary?.trim() ||
    hasNoConnectedChatModel(state.chatModelCatalog ?? [], state.modelAuthStatusResult)
  );
}

export function createChatModelSetupBanner(
  onAction: () => void,
  text = t("modelSetup.required.body"),
): ChatComposerDisabledBanner {
  return {
    kind: "above-composer",
    text: `${text} ${t("modelSetup.commandHint")}`,
    actionLabel: t("modelSetup.required.action"),
    onAction,
  };
}
