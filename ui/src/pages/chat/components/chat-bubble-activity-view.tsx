import type { JSX } from "@solidjs/web";
import { createMemo } from "solid-js";

export function ChatBubbleActivity(props: {
  label: string;
  icon?: JSX.Element;
  children: JSX.Element;
  open?: boolean;
}) {
  const open = createMemo(() => props.open);
  return (
    <details class="chat-bubble-activity" open={open()}>
      <summary
        class="chat-bubble-activity__summary"
        aria-label={props.label}
        title={props.icon ? props.label : undefined}
      >
        {props.icon}
        <span>{props.label}</span>
        <span aria-hidden="true">›</span>
      </summary>
      <div class="chat-bubble-activity__details">{props.children}</div>
    </details>
  );
}
