import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import { LinkedText } from "../../../components/config-error.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { takeGraphemes } from "../../../lib/graphemes.ts";
import { t } from "../../../lib/reactive/i18n.ts";

const MAX_TITLE_GRAPHEMES = 80;

export function ChatRunFailureHeading(props: {
  title: string | undefined;
  repeatCount?: number;
  waiting?: boolean;
  waitingTitle?: JSX.Element;
}) {
  const overlongTitle = createMemo(() => {
    const title = props.title;
    return title && takeGraphemes(title, MAX_TITLE_GRAPHEMES) !== title ? title : undefined;
  });
  return (
    <>
      <div class="chat-run-failure__heading">
        <Icon name={props.waiting ? "clock" : "circleX"} class="chat-run-failure__icon" />
        <bdi class="chat-run-failure__title">
          <Show
            when={props.waiting}
            fallback={overlongTitle() ? t("chat.recovery.failedTitle") : props.title}
          >
            {props.waitingTitle}
          </Show>
        </bdi>
        <Show when={(props.repeatCount ?? 1) > 1}>
          <span class="chat-run-failure__repeat">
            · {t("chat.recovery.failedRepeatCount", { count: String(props.repeatCount) })}
          </span>
        </Show>
      </div>
      <Show when={overlongTitle()}>
        {(title) => (
          <p class="chat-run-failure__description" dir="auto">
            <LinkedText text={title()} />
          </p>
        )}
      </Show>
    </>
  );
}
