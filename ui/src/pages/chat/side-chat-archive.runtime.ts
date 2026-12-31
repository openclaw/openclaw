import type { ApplicationContext } from "../../app/context.ts";
import { isArchiveHeld, subscribeHeldArchives } from "../../components/session-archive-hold.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { PaneSessionChangeOptions, SplitPanePage } from "./chat-pane-shared.ts";
import { panesOf, setActivePane, setPaneSession } from "./split-layout.ts";

type LeftPane = { undo: () => void; commit?: () => void };

function leavePane(page: SplitPanePage): LeftPane {
  const layout = page.layout();
  const panes = () => {
    const current = page.layout();
    return current ? panesOf(current) : [];
  };
  const openPanes = () => {
    const open = panes();
    return open.length === 1 &&
      areUiSessionKeysEquivalent(open[0]?.sessionKey ?? "", page.sessionKey)
      ? ""
      : open.map((pane) => `${pane.id} ${pane.sessionKey}`).join(",");
  };
  const stayed = (left: string) =>
    openPanes() === left && areUiSessionKeysEquivalent(page.routeSessionKey(), page.sessionKey);
  const parentPane = panes().find(
    (pane) =>
      pane.id !== page.paneId && areUiSessionKeysEquivalent(pane.sessionKey, page.sessionKey),
  );
  if (!layout || !parentPane) {
    const show = (sessionKey: string) => {
      const current = page.layout();
      if (current) {
        page.persist(setPaneSession(current, page.paneId, sessionKey));
      }
      page.navigate(sessionKey);
    };
    show(page.sessionKey);
    const left = openPanes();
    return {
      undo: () => {
        if (stayed(left)) {
          show(page.sourceSessionKey);
        }
      },
    };
  }
  page.close(setActivePane(layout, parentPane.id), page.paneId, false, true);
  const left = openPanes();
  const commit = () => {
    if (!panes().some((pane) => pane.id === page.paneId)) {
      page.discard(page.paneId);
    }
  };
  return {
    undo: () => {
      if (stayed(left)) {
        page.persist(setActivePane(layout, page.paneId));
        page.navigate(page.sourceSessionKey);
      } else {
        commit();
      }
    },
    commit,
  };
}

export function leaveArchivedSideChat(
  key: string,
  sessions: Pick<ApplicationContext["sessions"], "archiveVisibility">,
  change: (options: PaneSessionChangeOptions) => void,
): void {
  if (!isArchiveHeld(key)) {
    return;
  }
  let left: LeftPane | undefined;
  change({
    takeOver: (page) => {
      left = leavePane(page);
      return true;
    },
  });
  const stop = subscribeHeldArchives(() => {
    if (isArchiveHeld(key)) {
      return;
    }
    stop();
    queueMicrotask(() => {
      if (sessions.archiveVisibility(key)) {
        left?.commit?.();
      } else {
        left?.undo();
      }
    });
  });
}
