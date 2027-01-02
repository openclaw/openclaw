import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enBoardDocument = {
  board: {
    label: "Session dashboard",
    tabsLabel: "Dashboard tabs",
    moreTabs: "More dashboard tabs",
    gridLabel: "Dashboard widgets",
    emptyTitle: "No widgets yet.",
    emptyHint: "Ask your agent to pin a status card here.",
    actionFailed: "Couldn’t save the dashboard change. Try again.",
    actionInProgress: "Another dashboard change is still being saved.",
    announcement: {
      moved: "Moved {title}.",
      resized: "Resized {title}.",
      removed: "Removed {title}.",
      granted: "Widget access allowed.",
      rejected: "Widget access rejected.",
    },
    widget: {
      cellLabel:
        "Dashboard widget: {title}. Use arrow keys to navigate. Hold Alt and press an arrow key to move it.",
      resizeHandle: en.board.widget.resizeHandle,
      menuLabel: en.board.widget.menuLabel,
      moveToTab: en.board.widget.moveToTab,
      noOtherTabs: en.board.widget.noOtherTabs,
      resize: en.board.widget.resize,
      autoHeight: en.board.widget.autoHeight,
      remove: en.board.widget.remove,
      deleteWidget: "Delete widget",
      deleteTitle: "Delete {title}?",
      deleteMessage: "This removes the widget from {board}.",
      deleteMessageUntitled: "This removes the widget from this dashboard.",
      kindMcp: "MCP",
      kindHtml: "HTML",
      kindReport: "Report",
      kindWebsite: "Website",
      kindBrowserDashboard: "Browser dashboard",
      pluginLoading: "Loading plugin widget…",
      disabledPlugin: "Widget from disabled plugin {pluginId}",
    },
  },
} satisfies TranslationMap;

export const registerBoardDocumentEnglish = Object.assign(
  () => {
    const { announcement, widget, ...labels } = enBoardDocument.board;
    Object.assign(en.board, labels);
    Object.assign(en.board.announcement, announcement);
    Object.assign(en.board.widget, widget);
  },
  { catalog: enBoardDocument },
);
