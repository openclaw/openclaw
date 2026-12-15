import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";

export function ChatRunFailureHeading(props: {
  title: JSX.Element;
  repeatCount?: number;
  waiting?: boolean;
}) {
  return (
    <div class="chat-run-failure__heading">
      <Icon name={props.waiting ? "clock" : "circleX"} class="chat-run-failure__icon" />
      <bdi class="chat-run-failure__title">{props.title}</bdi>
      <Show when={(props.repeatCount ?? 1) > 1}>
        <span class="chat-run-failure__repeat">
          · {t("chat.recovery.failedRepeatCount", { count: String(props.repeatCount) })}
        </span>
      </Show>
    </div>
  );
}
