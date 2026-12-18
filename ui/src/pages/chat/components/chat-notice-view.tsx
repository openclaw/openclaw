import { Show } from "solid-js";
import { ChatFailedReply } from "../chat-failed-reply-loader.ts";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

export function ChatNotice(props: ChatNoticeProps) {
  return (
    <Show
      when={props.item.runError?.runId || props.item.failure}
      keyed
      fallback={<ChatNoticeDetails {...props} />}
    >
      <ChatLazyBoundary hideError>
        <ChatFailedReply
          item={props.item}
          recovery={props.recovery}
          modelCatalog={props.modelCatalog}
          allowTextRecovery={props.allowTextRecovery}
        />
      </ChatLazyBoundary>
    </Show>
  );
}
