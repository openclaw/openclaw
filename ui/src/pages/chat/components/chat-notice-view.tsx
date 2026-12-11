import { Show } from "solid-js";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { ChatRunFailureNotice } from "./chat-run-failure-notice.tsx";

export function ChatNotice(props: ChatNoticeProps) {
  return (
    <Show when={props.item.runError?.runId} keyed fallback={<ChatNoticeDetails {...props} />}>
      <ChatRunFailureNotice {...props} />
    </Show>
  );
}
