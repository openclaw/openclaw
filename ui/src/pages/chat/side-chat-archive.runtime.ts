import type { ApplicationContext } from "../../app/context.ts";
import { isArchiveHeld, subscribeHeldArchives } from "../../components/session-archive-hold.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { PaneSessionChangeOptions, SplitPanePage } from "./chat-pane-shared.ts";
import { panesOf, setActivePane, setPaneSession } from "./split-layout.ts";

function leavePane(page: SplitPanePage): () => void {
  const layout = page.layout();
  const parentOpen =
    layout !== undefined &&
    panesOf(layout).some(
      (pane) =>
        pane.id !== page.paneId && areUiSessionKeysEquivalent(pane.sessionKey, page.sessionKey),
    );
  if (!layout || !parentOpen) {
    const show = (sessionKey: string) => {
      const current = page.layout();
      if (current) {
        page.persist(setPaneSession(current, page.paneId, sessionKey));
      }
      page.navigate(sessionKey);
    };
    show(page.sessionKey);
    return () => {
      if (areUiSessionKeysEquivalent(page.routeSessionKey(), page.sessionKey)) {
        show(page.sourceSessionKey);
      }
    };
  }
  page.close(layout, page.paneId, false);
  const openPanes = () => {
    const current = page.layout();
    const panes = current ? panesOf(current) : [];
    return panes.length > 1 ? panes.map((pane) => `${pane.id} ${pane.sessionKey}`).join(",") : "";
  };
  const left = openPanes();
  return () => {
    if (
      openPanes() === left &&
      areUiSessionKeysEquivalent(page.routeSessionKey(), page.sessionKey)
    ) {
      page.persist(setActivePane(layout, page.paneId));
      page.navigate(page.sourceSessionKey);
    }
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
  let restore: (() => void) | undefined;
  change({
    takeOver: (page) => {
      restore = leavePane(page);
      return true;
    },
  });
  const stop = subscribeHeldArchives(() => {
    if (isArchiveHeld(key)) {
      return;
    }
    stop();
    queueMicrotask(() => {
      if (!sessions.archiveVisibility(key)) {
        restore?.();
      }
    });
  });
}
