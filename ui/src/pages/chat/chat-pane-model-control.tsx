import { createMemo } from "solid-js";
import { resolveChatModelSnapshot } from "./components/chat-model-catalog-presentation.ts";
import { ChatModelControls } from "./components/chat-model-controls.tsx";
import type { ChatComposerSnapshot } from "./session-message-cache.ts";

export function ChatPaneModelControl(props: {
  model: Parameters<typeof ChatModelControls>[0] & { snapshot?: ChatComposerSnapshot };
  settingsInModelPicker?: boolean;
}) {
  const snapshot = createMemo(() => props.model.snapshot);
  const sessionKey = createMemo(() => props.model.sessionKey);
  // Unrelated pane frames must not manufacture a new offline catalog and selection.
  const savedModel = createMemo(() => resolveChatModelSnapshot(snapshot(), sessionKey()));
  return (
    <div
      class="chat-composer-model-control"
      data-composer-catalog-state={props.model.snapshot ? "stale" : undefined}
    >
      <ChatModelControls
        {...props.model}
        settingsInModelPicker={props.settingsInModelPicker}
        connected={props.model.snapshot ? false : props.model.connected}
        modelCatalog={savedModel()?.catalog ?? props.model.modelCatalog}
        modelCatalogState={savedModel()?.catalogState ?? props.model.modelCatalogState}
        thinkingSession={savedModel()?.thinkingSession ?? props.model.thinkingSession}
        fastModeDisplay={snapshot()?.speed}
        selectedSession={savedModel()?.session ?? props.model.selectedSession}
      />
    </div>
  );
}
