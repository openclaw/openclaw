import { lazy, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ChatFailedReply = lazy(() => import("./chat-failed-reply.tsx"), {
  export: "ChatFailedReply",
});

function FailedReplyText(props: ChatNoticeProps) {
  return (
    <div
      class="chat-group assistant chat-run-failure-row"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
    >
      <span class="chat-run-failure" role="status">
        {props.item.runError?.presentation?.title ?? t("chat.recovery.failedTitle")}
      </span>
    </div>
  );
}

export function ChatNotice(props: ChatNoticeProps) {
  const fallback = () => (
    <Show
      when={!props.recovery?.isFailureRetired?.(props.item.runError!.runId, props.item.timestamp)}
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <FailedReplyText {...props} />
    </Show>
  );
  return (
    <Show when={props.item.runError?.runId} keyed fallback={<ChatNoticeDetails {...props} />}>
      <ChatLazyBoundary fallback={fallback()} errorContent={fallback()}>
        <ChatFailedReply
          item={props.item}
          recovery={props.recovery}
          modelCatalog={props.modelCatalog}
        />
      </ChatLazyBoundary>
    </Show>
  );
}
