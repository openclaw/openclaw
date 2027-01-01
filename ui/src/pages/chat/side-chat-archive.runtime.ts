import type { ApplicationContext } from "../../app/context.ts";
import { isArchiveHeld, subscribeHeldArchives } from "../../components/session-archive-hold.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { PaneSessionChangeOptions, SplitPanePage } from "./chat-pane-shared.ts";
import {
  panesOf,
  reservePaneId,
  returnPane,
  setActivePane,
  setPaneSession,
} from "./split-layout.ts";

type LeftPane = { restore: () => void; archived?: () => void };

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
      restore: () => {
        if (stayed(left)) {
          show(page.sourceSessionKey);
        }
      },
    };
  }
  const release = reservePaneId(page.paneId);
  page.close(setActivePane(layout, parentPane.id), page.paneId, false, true);
  const left = openPanes();
  const discard = () => {
    release();
    page.context().chatAttachmentHandoff.clearPane(page.paneId);
  };
  return {
    restore: () => {
      const returned = stayed(left) ? returnPane(layout, page.layout(), page.paneId) : undefined;
      if (!returned) {
        discard();
        return;
      }
      release();
      page.persist(returned);
      page.navigate(page.sourceSessionKey);
    },
    archived: discard,
  };
}

export function leaveArchivedSideChat(
  key: string,
  sessions: Pick<ApplicationContext["sessions"], "archiveVisibility" | "subscribe">,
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
  let settled = false;
  const settle = () =>
    queueMicrotask(() => {
      const visibility = sessions.archiveVisibility(key);
      if (settled || isArchiveHeld(key) || visibility === "pending") {
        return;
      }
      settled = true;
      stopHeld();
      stopSessions();
      if (visibility) {
        left?.archived?.();
      } else {
        left?.restore();
      }
    });
  const stopHeld = subscribeHeldArchives(settle);
  const stopSessions = sessions.subscribe(settle);
}
