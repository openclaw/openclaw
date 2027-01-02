import type { ApplicationContext } from "../../app/context.ts";
import { isArchiveHeld, subscribeHeldArchives } from "../../components/session-archive-hold.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { PaneSessionChangeOptions, SplitPanePage } from "./chat-pane-shared.ts";
import { returnPane } from "./split-layout-return.ts";
import type { ChatSplitLayout } from "./split-layout-types.ts";
import {
  insertPane,
  panesOf,
  reservedPanes,
  setActivePane,
  setPaneSession,
} from "./split-layout.ts";

type LeftPane = { mayReturn: () => boolean; restore: () => void; release?: () => void };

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
    page.navigable() &&
    openPanes() === left &&
    areUiSessionKeysEquivalent(page.routeSessionKey(), page.sessionKey);
  const isQueued = () => {
    const { deferredIntentCount, deferredIntentDraining } = page.context().gateway.snapshot;
    return Boolean(deferredIntentCount || deferredIntentDraining);
  };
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
      mayReturn: () => isQueued() && stayed(left),
      restore: () => {
        if (stayed(left)) {
          show(page.sourceSessionKey);
        }
      },
    };
  }
  const reserved = { id: page.paneId };
  reservedPanes.add(reserved);
  const release = () => void reservedPanes.delete(reserved);
  page.close(setActivePane(layout, parentPane.id), page.paneId, false, true);
  const left = openPanes();
  return {
    mayReturn: () => isQueued() && stayed(left),
    restore: () => {
      const returned = stayed(left) ? returnPane(layout, page.layout(), page.paneId) : undefined;
      release();
      if (!returned) {
        return;
      }
      page.persist(returned);
      page.navigate(page.sourceSessionKey);
    },
    release,
  };
}

/** The split that adds the main chat to the left of an open side chat; undefined for other chats. */
export async function besideMainChat(
  sessions: ApplicationContext["sessions"],
  sessionKey: string,
  open: ChatSplitLayout,
): Promise<ChatSplitLayout | undefined> {
  const row =
    sessions.state.result?.sessions.find(({ key }) => key === sessionKey) ??
    (await sessions.describe({ key: sessionKey })).session;
  return row?.createdSurface === "side-chat" && row.parentSessionKey
    ? setActivePane(
        insertPane(open, open.activePaneId, row.parentSessionKey, "left"),
        open.activePaneId,
      )
    : undefined;
}

export async function archiveSideChat(
  key: string,
  sessions: Pick<ApplicationContext["sessions"], "archiveVisibility" | "subscribe">,
  pane: {
    sessionKey: () => string;
    archive: () => Promise<unknown>;
    change: (options: PaneSessionChangeOptions) => void;
  },
): Promise<void> {
  const isShown = () => areUiSessionKeysEquivalent(key, pane.sessionKey());
  const wasShown = isShown();
  await pane.archive();
  if (!wasShown || !isShown() || !isArchiveHeld(key)) {
    return;
  }
  let left: LeftPane | undefined;
  pane.change({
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
      if (visibility) {
        left?.release?.();
        if (left?.mayReturn()) {
          return;
        }
      }
      settled = true;
      stopHeld();
      stopSessions();
      if (!visibility) {
        left?.restore();
      }
    });
  const stopHeld = subscribeHeldArchives(settle);
  const stopSessions = sessions.subscribe(settle);
}
