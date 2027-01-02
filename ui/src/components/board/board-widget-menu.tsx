import { createMemo, createSignal, createUniqueId, onSettled } from "solid-js";
import { isNativeAndroidHost } from "../../app/native-web-chrome.ts";
import type { BoardTab, BoardWidget } from "../../lib/board/types.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { Icon } from "../solid/icon.tsx";
import { MaterialIcon, type MaterialIconName } from "../solid/material-icon.tsx";
import { MenuHeading } from "../solid/menu-heading.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "../solid/menu.tsx";
import { BOARD_SIZE_PRESETS } from "./board-widget-cell-options.ts";

type BoardMenuSection = "move" | "resize";

export function boardWidgetMenuEntries(params: {
  widget: BoardWidget;
  tabs: readonly BoardTab[];
  disabled: boolean;
  sections?: { open: BoardMenuSection | undefined };
}): MenuEntry[] {
  const tabs = params.tabs.filter((tab) => tab.tabId !== params.widget.tabId);
  const { sections } = params;
  const section = (
    id: BoardMenuSection,
    label: string,
    icon: MaterialIconName,
    items: MenuEntry[],
  ): MenuEntry[] =>
    sections
      ? [
          {
            id: `section:${id}`,
            label,
            closeOnSelect: false,
            attributes: { "aria-expanded": sections.open === id ? "true" : "false" },
            icon: <MaterialIcon name={icon} size={22} />,
            details: <MaterialIcon name="expand_more" size={18} />,
          },
          ...(sections.open === id ? items : []),
        ]
      : [
          {
            kind: "content",
            id: `${id}-heading`,
            content: <MenuHeading label={label} />,
          },
          ...items,
        ];
  return [
    ...section("move", t("board.widget.moveToTab"), "drive_file_move", [
      ...tabs.map((tab) => ({
        id: `move:${tab.tabId}`,
        label: tab.title,
        disabled: params.disabled,
      })),
      ...(tabs.length
        ? []
        : [
            {
              kind: "content" as const,
              id: "no-tabs",
              content: (
                <span class="board-widget__menu-empty">{t("board.widget.noOtherTabs")}</span>
              ),
            },
          ]),
    ]),
    ...section("resize", t("board.widget.resize"), "open_in_full", [
      ...Object.entries(BOARD_SIZE_PRESETS).map(([label, size]) => ({
        id: `resize:${label}`,
        label: label.toUpperCase(),
        class: "board-widget__preset",
        disabled: params.disabled,
        details: (
          <span>
            {size.w}×{size.h}
          </span>
        ),
      })),
      ...(params.widget.contentKind === "html"
        ? [
            {
              id: "height:auto",
              label: t("board.widget.autoHeight"),
              class: "board-widget__preset",
              type: "checkbox" as const,
              checked: params.widget.heightMode !== "fixed",
              disabled: params.disabled,
            },
          ]
        : []),
    ]),
    ...(sections
      ? []
      : [
          {
            kind: "content" as const,
            id: "separator",
            content: <div class="board-widget__menu-separator" role="separator" />,
          },
        ]),
    {
      id: "remove",
      label: isNativeAndroidHost() ? t("board.widget.deleteWidget") : t("board.widget.remove"),
      class: "board-widget__menu-danger",
      disabled: params.disabled,
      icon: sections ? (
        <MaterialIcon name="delete" size={22} />
      ) : (
        <span class="board-widget__menu-icon" aria-hidden="true">
          <Icon name="trash" />
        </span>
      ),
    },
  ];
}

export function BoardWidgetMenu(props: {
  widget: BoardWidget;
  tabs: readonly BoardTab[];
  disabled: boolean;
  onSelect: (value: string) => void;
  ref: (handle: MenuHandle) => void;
}) {
  const id = createUniqueId();
  const android = isNativeAndroidHost();
  const [section, setSection] = createSignal<BoardMenuSection>();
  let menu: MenuHandle | undefined;
  onSettled(() =>
    android
      ? listen(window, "openclaw:native-file-back", (event) => {
          if (menu?.overlay.open && menu.close()) {
            event.preventDefault();
          }
        })
      : undefined,
  );
  const items = createMemo(
    () =>
      boardWidgetMenuEntries({
        widget: props.widget,
        tabs: props.tabs,
        disabled: props.disabled,
        sections: android ? { open: section() } : undefined,
      }),
    { lazy: true },
  );
  return (
    <Menu
      id={id}
      lazy
      ref={(handle) => {
        menu = handle;
        props.ref(handle);
      }}
      class="board-widget__menu"
      panelClass="board-widget__menu-panel"
      triggerClass="board-widget__menu-trigger"
      trigger={android ? <MaterialIcon name="more_horiz" size={24} /> : "⋮"}
      triggerAttributes={{ title: t("board.widget.menuLabel") }}
      label={t("board.widget.menuLabel")}
      placement="bottom-end"
      items={items()}
      onOpenChange={(open) => {
        if (!open) {
          setSection(undefined);
        }
      }}
      onSelect={(item, event) => {
        event.preventDefault();
        if (item.id === "section:move" || item.id === "section:resize") {
          const next = item.id === "section:move" ? "move" : "resize";
          setSection((current) => (current === next ? undefined : next));
          return;
        }
        props.onSelect(item.id);
      }}
    />
  );
}
