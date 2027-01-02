import { createMemo } from "solid-js";
import { resolveChatModelSnapshot } from "./components/chat-model-catalog-presentation.ts";
import { ChatModelControls } from "./components/chat-model-controls.tsx";
import type { ChatComposerSnapshot } from "./session-message-cache.ts";

export function ChatPaneModelControl(props: {
  model: Parameters<typeof ChatModelControls>[0] & { snapshot?: ChatComposerSnapshot };
}) {
  const snapshot = createMemo(() => props.model.snapshot);
  const sessionKey = createMemo(() => props.model.sessionKey);
  const savedModel = createMemo(() => resolveChatModelSnapshot(snapshot(), sessionKey()));
  const pending = () => {
    const catalog = props.model.modelCatalogState;
    return (
      !snapshot() &&
      !catalog.hasSnapshot &&
      !catalog.retired &&
      (catalog.status === "idle" || catalog.status === "loading")
    );
  };
  return (
    <div
      class="chat-composer-model-control"
      style={{ "min-width": pending() && !props.model.modelPickerOpen ? "min(158px, 100%)" : undefined }}
      data-composer-catalog-state={props.model.snapshot ? "stale" : undefined}
    >
      <ChatModelControls
        {...props.model}
        initialDefaultsPending={pending()}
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
