import { Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatFailedReply } from "../chat-failed-reply-loader.ts";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import {
  isTextOnlyChatFailure,
  readChatFailurePresentation,
  readChatFailureTitle,
} from "./chat-failure-presentation.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatRunFailureHeading } from "./chat-run-failure-heading.tsx";

function FailedReplyText(props: ChatNoticeProps & { retired?: boolean }) {
  const title = () => {
    const notice = props.item.runError!;
    return props.retired
      ? readChatFailureTitle(notice, readChatFailurePresentation(notice, props.modelCatalog))
      : (notice.presentation?.title ?? t("chat.recovery.failedTitle"));
  };
  return (
    <div
      class="chat-group assistant chat-run-failure-row"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
    >
      <div class="chat-run-failure" role="status">
        <div class="chat-run-failure__body">
          <ChatRunFailureHeading title={title()} repeatCount={props.item.repeatCount} />
        </div>
      </div>
    </div>
  );
}

export function ChatNotice(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const retired = () => props.recovery?.isFailureRetired?.(failure().runId);
  const fallback = () => (
    <Show
      when={
        !retired() || isTextOnlyChatFailure(failure(), props.item.repeatCount, props.modelCatalog)
      }
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <FailedReplyText {...props} retired={retired()} />
    </Show>
  );
  return (
    <Show when={props.item.runError?.runId} keyed fallback={<ChatNoticeDetails {...props} />}>
      <ChatLazyBoundary fallback={fallback()} errorContent={fallback()} hideError={retired()}>
        <ChatFailedReply
          item={props.item}
          recovery={props.recovery}
          modelCatalog={props.modelCatalog}
        />
      </ChatLazyBoundary>
    </Show>
  );
}
