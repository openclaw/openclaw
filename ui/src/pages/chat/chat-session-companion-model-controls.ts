import type { ModelCatalogEntry } from "../../api/types.ts";
import type {
  ChatSessionCompanionModelSelection,
  ChatSessionCompanionThread,
} from "./chat-session-companion.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  readChatModelCatalogState,
  refreshChatModelCatalogOnDemand,
} from "./chat-state-refresh.ts";
import type { ChatModelControlsProps } from "./components/chat-model-controls.types.ts";

const sideChatCatalogs = new WeakMap<ModelCatalogEntry[], ModelCatalogEntry[]>();

export function createSideChatModelControlProps(params: {
  state: ChatPageHost;
  companion: ChatSessionCompanionThread;
  onSelect: (patch: ChatSessionCompanionModelSelection) => void;
}): ChatModelControlsProps {
  const { state, companion } = params;
  const selection = companion.modelSelection ?? {};
  const sessionKey = `side-chat:${state.sessionKey}`;
  const sourceCatalog = state.chatModelCatalog;
  let catalog = sideChatCatalogs.get(sourceCatalog);
  if (!catalog) {
    catalog = sourceCatalog.map(({ runtimeChoices: _runtimeChoices, ...entry }) => entry);
    sideChatCatalogs.set(sourceCatalog, catalog);
  }
  return {
    activeRunId: null,
    agentDefaultModel: companion.defaultModel,
    connected: state.connected,
    gatewayAvailable: Boolean(state.client),
    loading: false,
    modelCatalog: catalog,
    modelCatalogState: readChatModelCatalogState(state),
    modelOverrides: { [sessionKey]: selection.model ?? null },
    modelSwitching: false,
    sending: companion.turns.some((turn) => turn.status === "pending"),
    sessionKey,
    selectedSession: undefined,
    sessionsResult: null,
    stream: null,
    onModelSelect: (value) => params.onSelect({ model: value || undefined }),
    onModelPickerOpen: () => refreshChatModelCatalogOnDemand(state),
  };
}
