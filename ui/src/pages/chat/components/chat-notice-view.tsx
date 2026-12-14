import { createMemo, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { ChatFailedReply } from "../chat-failed-reply-loader.ts";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { readRetiredChatFailureTitle } from "./chat-failure-text.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { ChatRunFailureHeading } from "./chat-run-failure-heading.tsx";

export function ChatNotice(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const retirement = () => props.recovery?.failureRetirement?.(failure().runId);
  const retired = () => retirement() !== undefined;
  const retiredTitle = createMemo(() =>
    retired()
      ? readRetiredChatFailureTitle(failure(), props.item.repeatCount, retirement() === "inline")
      : undefined,
  );
  const fallback = () => (
    <Show
      when={!retired() || retiredTitle() !== undefined}
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <div
        class="chat-group assistant chat-run-failure-row"
        data-chat-row-key={props.item.key}
        data-ts={String(props.item.timestamp)}
      >
        <div class="chat-run-failure" role="status">
          <div class="chat-run-failure__body">
            <ChatRunFailureHeading
              title={
                retiredTitle() ?? failure().presentation?.title ?? t("chat.recovery.failedTitle")
              }
              repeatCount={props.item.repeatCount}
            />
          </div>
        </div>
      </div>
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
