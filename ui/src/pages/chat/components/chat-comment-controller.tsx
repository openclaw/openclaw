import { lazy, Show } from "solid-js";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const CommentActions = lazy(() => import("./chat-comment-actions.runtime.ts"), {
  export: "ChatCommentController",
});

export function ChatCommentController(view: Parameters<typeof CommentActions>[0]) {
  return (
    <Show when={view.props.attachments?.some((attachment) => attachment.selectionAnnotation)}>
      <ChatLazyBoundary>
        <CommentActions {...view} />
      </ChatLazyBoundary>
    </Show>
  );
}
