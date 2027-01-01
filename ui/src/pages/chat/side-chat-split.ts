import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  preparePaneSessionHandoff,
  type PendingSplitPane,
  type SplitPanePage,
  type SplitPaneRestore,
} from "./chat-pane-shared.ts";
import { findPane, panesOf, setActivePane, setPaneSession } from "./split-layout.ts";

export function openSplitPane(draft: string, restore?: SplitPaneRestore) {
  return (page: SplitPanePage): boolean => {
    const { next, sessionKey } = page;
    preparePaneSessionHandoff(page.context(), next.activePaneId, sessionKey, {
      draft,
      focus: true,
      attachments: [],
      ...restore,
    });
    page.persist(next);
    page.navigate(sessionKey);
    return true;
  };
}

export function reopenSplitPane(keys: readonly string[], focus: boolean, foreground: boolean) {
  return (page: SplitPanePage): boolean => {
    const layout = page.layout();
    const panes = layout ? panesOf(layout) : [];
    const shown = (page.narrow() ? keys.slice(0, 1) : keys)
      .map((key) => panes.find((pane) => areUiSessionKeysEquivalent(key, pane.sessionKey)))
      .find((pane) => pane !== undefined);
    if (!foreground) {
      if (!shown && !page.narrow()) {
        page.persist(setActivePane(page.next, page.paneId));
      }
      return true;
    }
    if (layout && shown) {
      page.persist(setActivePane(layout, shown.id));
      page.navigate(shown.sessionKey);
      if (focus) {
        page.focus(shown.id, shown.sessionKey);
      }
      return true;
    }
    if (focus) {
      preparePaneSessionHandoff(page.context(), page.next.activePaneId, page.sessionKey, {
        draft: "",
        attachments: [],
        focus,
        keepComposer: true,
      });
    }
    page.persist(page.next);
    page.navigate(page.sessionKey);
    return true;
  };
}

export function openPendingSplitPane(pending: (pane: PendingSplitPane) => void) {
  return (page: SplitPanePage): boolean => {
    const { next, paneId, sessionKey } = page;
    const newPaneId = next.activePaneId;
    const ownsPane = () => {
      const layout = page.layout();
      const located = layout && findPane(layout, newPaneId)?.pane;
      return layout && located?.sessionKey === sessionKey ? layout : undefined;
    };
    if (newPaneId !== paneId) {
      page.sources.set(newPaneId, {
        paneId,
        columnId: findPane(next, paneId)?.column.id ?? "",
      });
    } else {
      page.sources.set(paneId, {
        paneId,
        columnId: findPane(next, paneId)?.column.id ?? "",
        replacedSessionKey: page.sourceSessionKey,
      });
    }
    page.persist(setActivePane(next, paneId));
    pending({
      id: newPaneId,
      hasPane: (id) => {
        const layout = page.layout();
        return layout !== undefined && findPane(layout, id) !== undefined;
      },
      visible: () => !page.narrow() || page.layout()?.activePaneId === newPaneId,
      selected: () => {
        const active = page.layout()?.activePaneId;
        return active === paneId || active === newPaneId;
      },
      activate: () => {
        const layout = ownsPane();
        if (layout) {
          page.persist(setActivePane(layout, newPaneId));
        }
      },
      isOpen: () => ownsPane() !== undefined,
      open: (draft, requestedForeground, restore) => {
        const layout = ownsPane();
        if (!layout) {
          return;
        }
        const source = findPane(layout, paneId)?.pane;
        const foreground =
          page.navigable() &&
          (requestedForeground ??
            (layout.activePaneId === newPaneId ||
              (layout.activePaneId === paneId &&
                source !== undefined &&
                areUiSessionKeysEquivalent(source.sessionKey, page.sourceSessionKey))));
        preparePaneSessionHandoff(page.context(), newPaneId, sessionKey, {
          draft,
          focus: foreground,
          attachments: [],
          ...restore,
        });
        if (foreground) {
          page.persist(setActivePane(layout, newPaneId));
          page.navigate(sessionKey);
        } else if (layout.activePaneId === newPaneId) {
          const routeKey = page.routeSessionKey();
          const routed =
            panesOf(layout).find(
              (candidate) =>
                candidate.id !== newPaneId &&
                areUiSessionKeysEquivalent(candidate.sessionKey, routeKey),
            ) ?? source;
          page.persist(routed ? setActivePane(layout, routed.id) : layout);
        } else {
          page.persist(layout);
        }
      },
      select: (key) => {
        const layout = ownsPane();
        if (layout) {
          page.forget(newPaneId, sessionKey);
          page.persist(setActivePane(setPaneSession(layout, newPaneId, key), newPaneId));
          page.navigate(key);
        }
      },
      close: () => {
        const layout = ownsPane();
        if (layout) {
          page.close(layout, newPaneId, true);
        }
      },
    });
    return true;
  };
}
