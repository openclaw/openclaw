import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  ensureSidebarConversation,
  promoteSidebarPanel,
  setSidebarDock,
  setSidebarExpanded,
  sidebarDock,
  toggleSidebarPanelExpanded,
} from "../sidebar-layout.ts";
import {
  readChatLayoutControls,
  type ChatPaneLayoutMenuProps,
} from "./chat-header-panel-actions.tsx";
import type { ChatQuickAction } from "./chat-quick-action.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

export function chatPaneLayoutModel(props: ChatPaneLayoutMenuProps) {
  const { controls, main, panel, side, split } = readChatLayoutControls(props);
  const { focus: layout, expand, closeSide } = controls;
  const actions: ChatQuickAction[] = [];
  if (layout) {
    actions.push({
      id: "focus",
      className: "chat-panel-focus",
      label: t(layout.expanded ? "chat.sidePanel.restore" : "chat.sidePanel.expand"),
      icon: layout.expanded ? "minimize" : "maximize",
      active: layout.expanded === true,
      onActivate: () =>
        props.onLayoutChange?.(
          setSidebarExpanded(ensureSidebarConversation(layout), layout.expanded !== true),
          { dashboardPresentation: "personal" },
        ),
    });
  }
  if (layout && split && side && main && panel) {
    actions.push({
      id: "swap",
      className: "chat-panel-swap",
      label: t("chat.sidePanel.swap", { main: main.label, side: panel.label }),
      icon: "arrowLeftRight",
      onActivate: () => props.onLayoutChange?.(promoteSidebarPanel(layout, side.id)),
    });
  }
  if (expand) {
    actions.push({
      id: "expand-side-panel",
      className: "side-panel__expand",
      label: t("chat.sidePanel.expandPanel", { panel: expand.panel.label }),
      icon: "maximize",
      onActivate: () =>
        props.onLayoutChange?.(toggleSidebarPanelExpanded(expand.layout, expand.side.id), {
          dashboardPresentation: "personal",
        }),
    });
  }
  if (closeSide) {
    actions.push({
      id: "close-side-panel",
      label: t("chat.sidebarColumns.close", { panel: closeSide.panel.label }),
      icon: "x",
      onActivate: () => props.onCloseSidePanel?.(closeSide.side.slot),
    });
  }
  if (controls.toggle) {
    actions.push({
      id: "side-panel",
      className: "chat-side-panel-toggle",
      label: t(split ? "chat.sidePanel.minimize" : "chat.sidePanel.label"),
      icon: split ? "panelRightClose" : "panelRightOpen",
      active: split,
      onActivate: controls.toggle,
    });
  }
  actions.push(...(props.layoutMenuActions ?? []));
  for (const [id, label, icon, callback] of [
    ["open-split-view", "chat.splitView.open", "columns2", controls.openSplit],
    ["split-down", "chat.splitView.splitDown", "panelBottomOpen", controls.splitDown],
    ["split-right", "chat.splitView.splitRight", "panelRightOpen", controls.splitRight],
    ["close-pane", "chat.splitView.closePane", "x", controls.closePane],
  ] as const) {
    if (callback) {
      actions.push({
        id,
        label: t(label),
        className: id === "open-split-view" ? "chat-open-split-view" : `chat-pane__${id}`,
        icon,
        disabled: props.actionsDisabled,
        onActivate: () =>
          id === "open-split-view" ? props.onOpenSplitView?.() : callback(props.paneId),
      });
    }
  }
  if (layout && !props.narrow && split) {
    for (const [dock, label, icon] of [
      ["left", "dockLeft", "panelLeftOpen"],
      ["right", "dockRight", "panelRightOpen"],
      ["bottom", "dockBottom", "panelBottomOpen"],
    ] as const) {
      actions.push({
        id: `dock-${dock}`,
        label: t(`chat.sidePanel.${label}`),
        icon,
        active: sidebarDock(layout) === dock,
        onActivate: () =>
          props.onLayoutChange?.(setSidebarDock(layout, dock), { geometryOnly: true }),
      });
    }
  }
  const panelActions: ChatQuickAction[] = props.panelMenuActions ?? [];
  const allActions = [...actions, ...panelActions];
  return {
    actions,
    panelActions,
    allActions,
    mainHeaderLink: main?.headerLink,
    sideHeaderLink: panel?.headerLink,
  };
}
