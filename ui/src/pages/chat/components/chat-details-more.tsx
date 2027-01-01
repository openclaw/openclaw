import { onSettled, Show } from "solid-js";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { focusProgrammatically } from "../../../lib/programmatic-focus.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatDetailsEnglish);

type ChatDetailsMoreProps = {
  hidden: number;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  disabled?: boolean;
};

export function ChatDetailsMore(props: ChatDetailsMoreProps) {
  return (
    <Show when={props.hidden > 0}>
      <MoreButton {...props} />
    </Show>
  );
}

function MoreButton(props: ChatDetailsMoreProps) {
  let button: HTMLButtonElement | undefined;
  onSettled(() => {
    const heading = button?.closest("details")?.firstElementChild;
    return () => {
      if (heading instanceof HTMLElement && document.activeElement === button) {
        queueMicrotask(() => focusProgrammatically(heading, { preventScroll: true }));
      }
    };
  });
  return (
    <button
      ref={(element) => (button = element)}
      type="button"
      class="chat-details__more"
      disabled={props.disabled}
      aria-expanded={props.expanded ? "true" : "false"}
      onClick={() => props.onExpandedChange(!props.expanded)}
    >
      {props.expanded
        ? t("chat.sessionDetails.showLess")
        : t("chat.sessionDetails.showMore", { count: String(props.hidden) })}
    </button>
  );
}
