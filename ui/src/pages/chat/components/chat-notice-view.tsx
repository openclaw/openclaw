import { Show } from "solid-js";
import { ChatNoticeDetails, type ChatNoticeProps } from "./chat-divider.tsx";
import { ChatRunFailureNotice } from "./chat-run-failure-notice.tsx";

export function ChatNotice(props: ChatNoticeProps) {
  return (
    <Show when={props.item.runError?.runId} keyed fallback={<ChatNoticeDetails {...props} />}>
      {(runId) => (
        <div
          data-chat-row-key={props.item.key}
          data-ts={String(props.item.timestamp)}
          data-run-failure={runId}
        >
          <ChatRunFailureNotice {...props} />
        </div>
      )}
    </Show>
  );
}
