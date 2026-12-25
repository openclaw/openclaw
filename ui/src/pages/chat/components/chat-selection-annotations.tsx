import { lazy, Show } from "solid-js";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ChatSelectionAnnotationRows = lazy(() => import("./chat-selection-annotation-rows.tsx"), {
  export: "ChatSelectionAnnotationRows",
});

export function ChatSelectionAnnotations(props: ChatAttachmentControlsProps) {
  return (
    <Show when={props.attachments?.some((attachment) => attachment.selectionAnnotation)}>
      <ChatLazyBoundary>
        <ChatSelectionAnnotationRows {...props} />
      </ChatLazyBoundary>
    </Show>
  );
}
