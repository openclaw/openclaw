import type { JSX } from "@solidjs/web";
import { t } from "../../lib/reactive/i18n.ts";
import { Icon } from "./icon.tsx";

export function SidebarSessionActions(props: {
  triggerRef: (button: HTMLButtonElement) => void;
  label: () => string;
  expanded: () => boolean;
  disabled?: boolean;
  onMenu: (button: HTMLButtonElement) => void;
  children?: JSX.Element;
}) {
  return (
    <span class="sidebar-recent-session__aside session-row-aside">
      <span class="session-row-actions">
        {props.children}
        <button
          class="session-action"
          ref={props.triggerRef}
          disabled={props.disabled}
          type="button"
          aria-label={`${t("chat.sidebar.openSessionMenu")}: ${props.label()}`}
          aria-haspopup="menu"
          aria-expanded={props.expanded() ? "true" : "false"}
          onClick={(event) => {
            event.stopPropagation();
            props.onMenu(event.currentTarget);
          }}
        >
          <Icon name="moreHorizontal" />
        </button>
      </span>
    </span>
  );
}
