import { createMemo, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatFailedReply } from "../chat-failed-reply-loader.ts";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { readChatFallbackFailureText, readRetiredChatFailureTitle } from "./chat-failure-text.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatRunFailureHeading } from "./chat-run-failure-heading.tsx";

export function ChatNotice(props: ChatNoticeProps) {
  const retirement = () => {
    const failure = props.item.runError;
    return failure && props.recovery?.failureRetirement?.(failure.runId);
  };
  const retired = () => retirement() !== undefined;
  const fallbackTitle = createMemo(() => {
    if (props.item.fallbackRunError) {
      return props.item.fallbackRunError.failureCause
        ? t("chat.recovery.failedTitle")
        : readChatFallbackFailureText(props.item.fallbackRunError.summary).title;
    }
    if (props.item.failure) {
      return props.item.text;
    }
    const failure = props.item.runError;
    const disposition = retirement();
    return failure && disposition
      ? readRetiredChatFailureTitle(failure, props.item.repeatCount, disposition === "inline")
      : (failure?.presentation?.title ?? t("chat.recovery.failedTitle"));
  });
  const fallback = () => (
    <Show
      when={fallbackTitle() !== undefined}
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <div
        class="chat-group assistant chat-run-failure-row"
        data-chat-row-key={props.item.key}
        data-ts={String(props.item.timestamp)}
      >
        <div class="chat-run-failure" role="status">
          <div class="chat-run-failure__body">
            <ChatRunFailureHeading title={fallbackTitle()} repeatCount={props.item.repeatCount} />
          </div>
        </div>
      </div>
    </Show>
  );
  return (
    <Show
      when={
        props.item.runError?.runId || props.item.failure || Boolean(props.item.fallbackRunError)
      }
      keyed
      fallback={<ChatNoticeDetails {...props} />}
    >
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
