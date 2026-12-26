import { Show, createMemo, createUniqueId } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import {
  Menu,
  type MenuEntry,
  type MenuHandle,
  type MenuItem,
} from "../../../components/solid/menu.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { sidebarDock } from "../sidebar-layout.ts";
import type { RegionProps } from "./chat-sidebar-region-types.ts";

export function DesktopFrameControls(
  props: Pick<RegionProps, "layout" | "callbacks"> & {
    onCloseAll: () => Promise<void>;
    closing: boolean;
    closable: boolean;
  },
) {
  const id = createUniqueId();
  let menu: MenuHandle | undefined;
  const positions = [
    { dock: "left", labelKey: "chat.sidePanel.positionLeft" },
    { dock: "right", labelKey: "chat.sidePanel.positionRight" },
    { dock: "bottom", labelKey: "chat.sidePanel.positionBelow" },
  ] as const;
  const expanded = () => props.layout.expanded && props.layout.expandedSide;
  const expandLabel = () =>
    expanded()
      ? t("chat.sidePanel.restore")
      : t("chat.sidePanel.expandPanel", { panel: t("chat.sidePanel.label") });
  const positionEntries: MenuEntry[] = [
    {
      kind: "content",
      id: "position-label",
      content: (
        <div class="side-panel-position-menu__label">{t("chat.sidePanel.panelPosition")}</div>
      ),
    },
    {
      kind: "group",
      id: "position",
      class: "side-panel-position",
      items: positions.map((position): MenuItem => ({
        id: position.dock,
        get label() {
          return t(position.labelKey);
        },
        type: "radio",
        get checked() {
          return sidebarDock(props.layout) === position.dock;
        },
        render: (attributes) => (
          <button
            {...attributes}
            type="button"
            class="side-panel-position__option"
            data-dock={position.dock}
          >
            <Icon name="sessionPanels" />
            <span>{t(position.labelKey)}</span>
          </button>
        ),
      })),
    },
  ];
  const closeEntries: MenuEntry[] = [
    {
      kind: "content",
      id: "close-separator",
      content: <div class="side-panel-position-menu__separator" role="separator" />,
    },
    {
      id: "close-all",
      get label() {
        return t("chat.sidePanel.closeAllTabs");
      },
      icon: <Icon name="x" />,
      get disabled() {
        return props.closing;
      },
    },
  ];
  const items = createMemo<MenuEntry[]>(() => [
    ...positionEntries,
    ...(props.closable && props.callbacks?.newTab ? closeEntries : []),
  ]);
  return (
    <>
      <Menu
        lazy="while-open"
        id={`side-panel-position-${id}`}
        label={t("chat.sidePanel.panelPosition")}
        panelClass="side-panel-position-menu"
        placement="bottom-end"
        triggerClass="oc-icon-button oc-icon-button--28 rail-header__action side-panel__frame-action"
        triggerAttributes={{ title: t("chat.sidePanel.panelPosition") }}
        trigger={<Icon name="moreHorizontal" />}
        disabled={!props.callbacks}
        ref={(handle) => {
          menu = handle;
        }}
        items={items()}
        onSelect={(item, event) => {
          if (item.id === "close-all") {
            event.preventDefault();
            menu?.close();
            void props.onCloseAll();
            return;
          }
          const position = positions.find((entry) => entry.dock === item.id);
          if (position) {
            event.preventDefault();
            menu?.close();
            props.callbacks?.setDock(position.dock);
          }
        }}
      />
      <button
        type="button"
        class="oc-icon-button oc-icon-button--28 rail-header__action side-panel__frame-action"
        title={expandLabel()}
        aria-label={expandLabel()}
        disabled={!props.callbacks}
        onClick={() => props.callbacks?.togglePanelExpanded()}
      >
        <Icon name={expanded() ? "sessionPanelRestore" : "sessionPanelExpand"} />
      </button>
      <Show when={sidebarDock(props.layout) === "bottom"}>
        <button
          type="button"
          class="oc-icon-button oc-icon-button--28 rail-header__action side-panel__frame-action"
          title={t("chat.sidePanel.minimizeTooltip")}
          aria-label={t("chat.sidePanel.minimize")}
          disabled={!props.callbacks}
          onClick={() => props.callbacks?.setOpen(false)}
        >
          <Icon name="x" />
        </button>
      </Show>
    </>
  );
}
