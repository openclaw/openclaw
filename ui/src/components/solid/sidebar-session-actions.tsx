import type { JSX } from "@solidjs/web";
import { t } from "../../lib/reactive/i18n.ts";
import { Icon } from "./icon.tsx";

export function SidebarSessionActions(props: {
  kind: "catalog" | "live";
  label: string;
  expanded: boolean;
  disabled?: boolean;
  triggerRef: (button: HTMLButtonElement) => void;
  onMenu: (button: HTMLButtonElement) => void;
  children?: JSX.Element;
}) {
  return (
    <span class="sidebar-recent-session__aside session-row-aside">
      <span class="session-row-actions">
        {props.children}
        <button
          class={["session-action", { "session-action--touch-menu": props.kind === "live" }]}
          ref={(button) => props.triggerRef(button)}
          data-sidebar-session-menu={props.kind === "live" ? "true" : undefined}
          data-catalog-session-menu={props.kind === "catalog" ? "true" : undefined}
          disabled={props.disabled}
          type="button"
          aria-label={`${t("chat.sidebar.openSessionMenu")}: ${props.label}`}
          aria-haspopup="menu"
          aria-expanded={props.expanded ? "true" : "false"}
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
