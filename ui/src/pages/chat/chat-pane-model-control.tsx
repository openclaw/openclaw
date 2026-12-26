import { createMemo } from "solid-js";
import { resolveChatModelSnapshot } from "./components/chat-model-catalog-presentation.ts";
import { ChatModelControls } from "./components/chat-model-controls.tsx";
import type { ChatComposerSnapshot } from "./session-message-cache.ts";

export function ChatPaneModelControl(props: {
  model: Parameters<typeof ChatModelControls>[0] & {
    snapshot?: ChatComposerSnapshot;
    canOpenSnapshotPicker?: boolean;
  };
}) {
  const snapshot = createMemo(() =>
    props.model.canOpenSnapshotPicker ? undefined : props.model.snapshot,
  );
  const sessionKey = createMemo(() => props.model.sessionKey);
  const savedModel = createMemo(() => resolveChatModelSnapshot(snapshot(), sessionKey()));
  return (
    <div
      class="chat-composer-model-control"
      data-composer-catalog-state={props.model.snapshot ? "stale" : undefined}
    >
      <ChatModelControls
        {...props.model}
        connected={savedModel() ? false : props.model.connected}
        fallbackModelLabel={props.model.snapshot?.name || props.model.snapshot?.id}
        modelCatalog={savedModel()?.catalog ?? props.model.modelCatalog}
        modelCatalogState={savedModel()?.catalogState ?? props.model.modelCatalogState}
        thinkingSession={savedModel()?.thinkingSession ?? props.model.thinkingSession}
        fastModeDisplay={props.model.snapshot?.speed}
        selectedSession={savedModel()?.session ?? props.model.selectedSession}
      />
    </div>
  );
}
