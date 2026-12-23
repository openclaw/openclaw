import type {
  GatewayAgentRow,
  GatewaySessionRow,
  ModelAuthStatusResult,
  ModelCatalogResult,
} from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import {
  chatModelUnavailableMessage,
  hasNoConnectedChatModel,
  resolveChatModelOverrideValue,
  resolveChatModelTarget,
  resolveChatModelUnavailableReason,
} from "../../lib/chat/model-select-state.ts";
import type { ChatModelCatalogState } from "../../lib/model-catalog-store.ts";
import {
  isSessionRuntimePinned,
  resolveModelRuntimeEntry,
} from "../../lib/model-runtime-choice.ts";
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
  const catalog = state.chatModelCatalog;
  const locked = state.activeSession?.modelSelectionLocked;
  const fallback = policy?.restricted
    ? locked
      ? null
      : policy.defaultModel
    : state.selectedAgent?.model?.primary;
  const {
    currentOverride,
    selectedEntry,
    selectedAgentRuntime: agentRuntime,
  } = resolveChatModelTarget({
    current: resolveChatModelOverrideValue(state),
    fallback: fallback ?? "",
    restricted: policy?.restricted,
    locked,
    source: state.activeSession?.modelOverrideSource,
    runtime: state.activeSession?.agentRuntime?.id,
    runtimePinned: isSessionRuntimePinned(state.activeSession?.agentRuntime),
    catalog,
  });
  const active = resolveModelRuntimeEntry(selectedEntry, agentRuntime);
  const model =
    !policy?.restricted && state.modelCatalogState.initialized === false
      ? undefined
      : currentOverride || fallback;
  const modelSetupRequired = requiresChatModelSetup(state);
  const provider =
    currentOverride && !policy?.restricted ? state.activeSession?.modelProvider : undefined;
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
    fallback === null &&
    (!active || (active.available === false && !active.unavailableReason))
  ) {
    modelUnavailableBanner = {
      kind: "above-composer",
      text: t(
        catalog.some((entry) => entry.manualSelectionAllowed !== false)
          ? locked
            ? "chat.modelControls.lockedSelection"
            : "chat.modelControls.selectionRequired"
          : "chat.modelControls.noPermittedModels",
      ),
    };
  } else {
    const reason = resolveChatModelUnavailableReason(model, undefined, catalog, agentRuntime);
    const message = chatModelUnavailableMessage(reason, inference);
    modelUnavailableBanner = !message
      ? undefined
      : reason === "auth-failed"
        ? {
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
    requiredReason: modelSetupRequired
      ? t("modelSetup.required.body")
      : retired
        ? t("chat.modelControls.modelsUnavailable")
        : modelUnavailableBanner?.text,
  };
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
