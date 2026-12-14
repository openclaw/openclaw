import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSystemNoticeEnglish } from "../../../i18n/locales/en-chat-system-notice.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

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
