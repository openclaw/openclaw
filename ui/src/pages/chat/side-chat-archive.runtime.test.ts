// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { holdArchive } from "../../components/session-archive-hold.ts";
import type { PaneSessionChangeOptions, SplitPanePage } from "./chat-pane-shared.ts";
import { archiveSideChat } from "./side-chat-archive.runtime.ts";
import type { ChatSplitLayout } from "./split-layout-types.ts";
import { closePane, insertPane, panesOf, singlePaneLayout } from "./split-layout.ts";

const main = "agent:main:main";
const side = "agent:main:dashboard:side";
type Visibility = "pending" | "archived" | undefined;

async function archive(queued: boolean) {
  let layout: ChatSplitLayout | undefined = insertPane(
    singlePaneLayout("c1", "p1", main),
    "p1",
    side,
    "right",
  );
  let visibility: Visibility = "pending";
  let navigable = true;
  const snapshot = { deferredIntentCount: queued ? 1 : 0 };
  const listeners = new Set<() => void>();
  let release = () => {};
  const page = {
    context: () => ({ gateway: { snapshot } }),
    paneId: "p2",
    sourceSessionKey: side,
    sessionKey: main,
    layout: () => layout,
    navigable: () => navigable,
    routeSessionKey: () => main,
    persist: (next: ChatSplitLayout) => {
      layout = next;
    },
    navigate: vi.fn(),
    close: (next: ChatSplitLayout, paneId: string) => {
      layout = closePane(next, paneId);
    },
  } as unknown as SplitPanePage;
  await archiveSideChat(
    side,
    {
      archiveVisibility: () => visibility,
      subscribe: (listener) => {
        const notify = () => listener({} as never);
        listeners.add(notify);
        return () => listeners.delete(notify);
      },
    },
    {
      sessionKey: () => side,
      archive: async () => {
        release = holdArchive({ keys: [side], settle: () => {} });
      },
      change: (options: PaneSessionChangeOptions) => void options.takeOver?.(page),
    },
  );
  return {
    listeners,
    panes: () => (layout ? panesOf(layout).map((pane) => pane.sessionKey) : []),
    leave: () => {
      navigable = false;
    },
    commit: () => release(),
    settle: async (next: Visibility) => {
      visibility = next;
      for (const notify of listeners) {
        notify();
      }
      await Promise.resolve();
    },
  };
}

it("brings the side chat back when a queued archive is refused after it showed as archived", async () => {
  const chat = await archive(true);
  expect(chat.panes()).toEqual([]);
  chat.commit();
  await chat.settle("archived");
  expect(chat.panes()).toEqual([]);
  await chat.settle(undefined);
  expect(chat.panes()).toEqual([main, side]);
  expect(chat.listeners.size).toBe(0);
});

it("leaves a finished archive alone when the side chat is restored later", async () => {
  const chat = await archive(false);
  chat.commit();
  await chat.settle("archived");
  expect(chat.listeners.size).toBe(0);
  await chat.settle(undefined);
  expect(chat.panes()).toEqual([]);
});

it("stops watching an archived side chat once the person has left", async () => {
  const chat = await archive(true);
  chat.commit();
  chat.leave();
  await chat.settle("archived");
  expect(chat.listeners.size).toBe(0);
  await chat.settle(undefined);
  expect(chat.panes()).toEqual([]);
});
