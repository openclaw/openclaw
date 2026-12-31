import { createMemo, createUniqueId, onSettled, Show } from "solid-js";
import { registerSessionNavigationEnglish } from "../i18n/locales/en-session-navigation.ts";
import { t, registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { sessionMenuItem } from "./session-menu-item.tsx";
import type { IconName } from "./solid/icon.tsx";
import { pointMenuTriggerAttributes } from "./solid/menu-trigger.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "./solid/menu.tsx";

registerEnglishCatalog(registerSessionNavigationEnglish);

type CatalogSessionMenuAction = "viewer" | "original" | "import" | "terminal" | "delete";
type Props = {
  x: number;
  y: number;
  trigger: HTMLElement | null;
  lastActive: string;
  terminalDisabled: boolean;
  canDelete: boolean;
  canImport: boolean;
  canOpenOriginal?: boolean;
  onAction: (action: CatalogSessionMenuAction) => void;
  onClose: () => void;
};
const actions: readonly [CatalogSessionMenuAction, string, IconName][] = [
  ["viewer", "chat.catalog.openInOpenClaw", "messageSquare"],
  ["original", "chat.catalog.openOriginal", "externalLink"],
  ["import", "chat.catalog.importToOpenClaw", "download"],
  ["terminal", "chat.catalog.openInTerminal", "terminal"],
  ["delete", "chat.catalog.deleteSession", "trash"],
];
const menus = new WeakMap<HTMLElement, MenuHandle>();

export const CatalogSessionMenu = defineSolidBridge<Props>(
  "openclaw-catalog-session-menu",
  (props, host) => {
    const id = createUniqueId();
    onSettled(() => () => menus.delete(host));
    const label = () => t("chat.catalog.sessionMenu");
    const items = createMemo<MenuEntry[]>(() =>
      actions
        .filter(([action]) =>
          action === "original"
            ? props.canOpenOriginal !== undefined
            : action === "import"
              ? props.canImport
              : action === "delete"
                ? props.canDelete
                : true,
        )
        .flatMap<MenuEntry>(([action, key, icon]) => {
          const disabled =
            (action === "terminal" && props.terminalDisabled) ||
            (action === "original" && !props.canOpenOriginal);
          const reason = disabled
            ? t(
                action === "terminal"
                  ? "chat.catalog.terminalUnavailable"
                  : "chat.catalog.originalUnavailable",
              )
            : undefined;
          const reasonId = disabled ? `${id}-${action}-unavailable` : undefined;
          const item = sessionMenuItem({
            id: action,
            label: t(key),
            icon,
            disabled,
            attributes: { title: reason, "aria-describedby": reasonId },
          });
          if (!reasonId) {
            return [item];
          }
          return [
            item,
            {
              kind: "content",
              id: reasonId,
              content: (
                <div class="session-menu__info" id={reasonId}>
                  {reason}
                </div>
              ),
            },
          ];
        }),
    );
    return (
      <Menu
        id={id}
        class="session-menu"
        panelClass="session-menu__panel"
        placement="bottom-start"
        label={label()}
        items={items()}
        ref={(handle) => {
          menus.set(host, handle);
          if (props.trigger) {
            handle.overlay.setReturnTarget(props.trigger);
          }
          handle.open();
        }}
        onSelect={(item) => {
          const action = actions.find(([value]) => value === item.id)?.[0];
          if (action) {
            props.onAction(action);
            if (!host.isConnected) {
              props.onClose();
            }
          }
        }}
        onOpenChange={(open) => {
          if (!open && host.isConnected) {
            props.onClose();
          }
        }}
        triggerAttributes={pointMenuTriggerAttributes({
          x: Math.max(8, Math.min(props.x, window.innerWidth - 248)),
          y: Math.max(
            8,
            Math.min(
              props.y,
              window.innerHeight -
                148 -
                (props.canDelete ? 40 : 0) -
                (props.canImport ? 40 : 0) -
                (props.canOpenOriginal !== undefined ? 40 : 0),
            ),
          ),
        })}
      >
        <Show when={props.lastActive}>
          <div class="session-menu__info">
            {t("sessionsView.lastActive", { time: props.lastActive })}
          </div>
        </Show>
      </Menu>
    );
  },
  {
    propertyChanged(host, key) {
      if (key === "trigger" && host.trigger) {
        menus.get(host)?.overlay.setReturnTarget(host.trigger);
      }
    },
    properties: {
      x: { default: 0, attribute: false },
      y: { default: 0, attribute: false },
      trigger: { default: null, attribute: false },
      lastActive: { default: "", attribute: false },
      terminalDisabled: { default: false, attribute: false },
      canDelete: { default: false, attribute: false },
      canImport: { default: false, attribute: false },
      canOpenOriginal: { default: undefined, attribute: false },
      onAction: { default: () => {}, attribute: false },
      onClose: { default: () => {}, attribute: false },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-catalog-session-menu": SolidBridgeElement<Props>;
  }
}
