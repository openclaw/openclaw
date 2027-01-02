/* @vitest-environment jsdom */

import { createSignal, flush, Show } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../../lib/sessions/session-capability.test-support.ts";
import { createContext, createGatewayHarness } from "../../../test-helpers/app-sidebar.ts";
import { createApplicationContextProvider } from "../../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { openSubmenu } from "../../../test-helpers/session-menu.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createChatMobileHostFixture } from "../chat-mobile-host.test-support.ts";
import { chatPaneLayoutModel } from "./chat-header-layout-model.ts";
import "./chat-header-session-menu.ts";
import type { HeaderSessionMenuPage } from "./chat-header-session-menu-mobile.tsx";
import { chatPaneHeaderSessionMenu, mountChatPaneHeader } from "./chat-pane-header.test-support.ts";

afterEach(() => document.body.replaceChildren());

async function menuFixture(
  mobile: boolean | undefined,
  group = "Alpha",
  context?: ApplicationContext,
) {
  const menu = document.createElement("openclaw-chat-header-session-menu");
  const onAction = vi.fn();
  const [currentPage, setCurrentPage] = createSignal<HeaderSessionMenuPage>();
  const [presented, setPresented] = createSignal(true);
  const open = vi.fn<(page: HeaderSessionMenuPage, source: HTMLElement) => void>(setCurrentPage);
  const close = vi.fn<() => void>(() => setCurrentPage(undefined));
  menu.mobile = mobile;
  menu.compact = true;
  menu.mobileHost = {
    open: (destination, source) => open(destination.page, source),
    close,
    isCurrent: (page) => presented() && currentPage() === page,
  };
  menu.onAction = onAction;
  menu.copyMarkdownAllowed = true;
  menu.archiveAllowed = true;
  menu.groups = ["Zebra", group];
  menu.session = { ...menu.session, sessionId: "session-123", label: "Session", category: "Zebra" };
  const container = context ? createApplicationContextProvider(context) : document.body;
  container.append(menu);
  if (context) {
    document.body.append(container);
  }
  await menu.updateComplete;
  expect(menu.openMenu()).toBe(true);
  flush();
  await menu.updateComplete;
  await import("./chat-header-session-menu-content.tsx");
  await waitForSolid(() =>
    expect(
      menu.querySelector(mobile ? '[value="mobile-copy"]' : '[value="rename"]'),
    ).not.toBeNull(),
  );
  return { menu, onAction, open, close, currentPage, setCurrentPage, setPresented };
}

it("copies through the native action and closes the whole mobile menu", async () => {
  const { menu, onAction, open } = await menuFixture(true);
  const panel = menu.querySelector<HTMLElement>(".chat-header-session-menu__panel")!;
  expect(menu.querySelector('[value="copy-session-link"]')).toBeNull();
  await openSubmenu(panel, "Copy");
  const copy = menu.querySelector<HTMLButtonElement>('[value="copy-session-id"]')!;
  expect(copy.textContent).toContain("Copy session ID");
  copy.click();
  flush();
  await menu.updateComplete;
  expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: "copy-session-id" });
  expect(panel.matches(":popover-open")).toBe(false);
  expect(open).not.toHaveBeenCalled();
});

it.each([
  ["alp", "Alpha"],
  ["M\u00fcnchen", "Mu\u0308nchen"],
  ["Mu\u0308nchen", "M\u00fcnchen"],
])("opens the controlled group picker and selects %s without autofocus", async (query, group) => {
  const { menu, open, close, onAction } = await menuFixture(true, group);
  menu.groups = [...menu.groups, ...Array.from({ length: 7 }, (_, index) => `Zzz ${index}`)];
  await menu.updateComplete;
  menu.querySelector<HTMLButtonElement>('[value="compact:open-group"]')!.click();
  flush();
  expect(open).toHaveBeenCalledOnce();
  const [page, source] = open.mock.calls[0]!;
  expect(page.key).toBe("session-group");
  expect(source).toBe(menu.querySelector(".chat-header-session-menu__trigger"));
  menu.mobilePageOpen = true;
  const mounted = mountSolid(() => [page.headerActions, page.content]);
  flush();
  expect(mounted.container.querySelector('input[type="search"]')).toBeNull();
  const buttons = () => [
    ...mounted.container.querySelectorAll<HTMLButtonElement>(".session-actions-page__group button"),
  ];
  const labels = buttons().map((button) => button.textContent);
  expect(labels.slice(0, 2)).toEqual([group, "Zebra"]);
  mounted.container.querySelector<HTMLButtonElement>(".chat-mobile-host__circle")!.click();
  flush();
  const search = mounted.container.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(document.activeElement).not.toBe(search);
  search.value = query;
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(buttons().some((button) => button.textContent === "Zebra")).toBe(false);
  const target = buttons().find((button) => button.textContent === group)!;
  target.click();
  expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: "move-to-group", category: group });
  expect(close).toHaveBeenCalledOnce();

  const retiredPage = mounted.container.querySelector(".session-actions-page")!;
  mounted.unmount();
  expect(menu.openMenu()).toBe(true);
  flush();
  menu.querySelector<HTMLButtonElement>('[value="compact:open-group"]')!.click();
  close();
  flush();
  menu.groups = ["Alpine"];
  await menu.updateComplete;
  expect(retiredPage.textContent).toContain(group);
  expect(retiredPage.textContent).not.toContain("Alpine");
});

it("lists the chats of the source chat's agent and searches the older ones", async () => {
  const row = (name: string, agentId = "helper"): GatewaySessionRow => ({
    key: `agent:${agentId}:dashboard:${name}`,
    agentId,
    kind: "direct",
    sessionId: name,
    label: name,
  });
  const lists: Record<string, unknown>[] = [];
  let answer: (() => Promise<void>) | undefined;
  const gateway = createGatewayHarness(
    createTestGatewayClient(async (method, raw) => {
      if (method !== "sessions.list") {
        return {};
      }
      const params = raw as Record<string, unknown>;
      lists.push(params);
      await answer?.();
      if (params.agentId !== "helper") {
        return sessionsResult([row("Main chat", "main")], 1);
      }
      return params.search
        ? sessionsResult(params.search === "none" ? [] : [row("Old main supervisor")], 1)
        : {
            ...sessionsResult(
              [row("Recent 0"), row("Recent 1"), { ...row("twin"), label: "Recent 1" }],
              1,
            ),
            totalCount: 300,
            hasMore: true,
            nextOffset: 200,
          };
    }),
  );
  gateway.publish({ hello: gatewayHelloForMethods(["sessions.patch", "sessions.list"]) });
  const sessions = createTestSessionCapability(gateway.gateway);
  await sessions.refresh({ agentId: "main", force: true });
  const context = createContext(gateway.gateway, sessions);
  const { menu } = await menuFixture(true, "Alpha", context);
  menu.session = { ...menu.session, row: row("source") };
  await menu.updateComplete;
  flush();
  const before = lists.length;
  let release = () => {};
  answer = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  menu.querySelector<HTMLButtonElement>('[value="compact:open-hand-over"]')!.click();
  flush();
  await waitForSolid(() => expect(menu.textContent).toContain("Loading…"));
  expect(menu.textContent).not.toContain("No matching chats");
  await vi.waitFor(() => expect(lists).toHaveLength(before + 1));
  release();
  await waitForSolid(() => expect(menu.textContent).toContain("Recent 1"));
  expect(menu.querySelectorAll(".oc-menu-item__details")).toHaveLength(2);
  expect(menu.textContent).not.toContain("Main chat");
  expect(lists.slice(before)).toEqual([expect.objectContaining({ agentId: "helper" })]);

  const search = menu.querySelector<HTMLInputElement>("input[data-search]")!;
  const type = (query: string) => {
    search.value = query;
    search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
  };
  answer = () => Promise.reject(new Error("Test failure"));
  type("Old");
  type("Old super");
  expect(menu.textContent).toContain("Loading…");
  await waitForSolid(() => expect(menu.textContent).toContain("Test failure"));
  expect(menu.textContent).not.toContain("No matching chats");
  answer = undefined;
  menu.querySelector<HTMLButtonElement>('[value="chats-retry"]')!.click();
  flush();
  await waitForSolid(() => expect(menu.textContent).toContain("Old main supervisor"));
  expect(menu.textContent).not.toContain("Recent 1");
  const searched = expect.objectContaining({
    agentId: "helper",
    search: "super",
    searchTitlesOnly: true,
  });
  expect(lists.slice(before + 1)).toEqual([searched, searched]);
  type("none");
  await waitForSolid(() => expect(menu.textContent).toContain("No matching chats"));
  type("");
  await waitForSolid(() => expect(menu.textContent).toContain("Recent 1"));
  await waitForSolid(() => expect(menu.textContent).not.toContain("Old main supervisor"));
  expect(sessions.state.result?.sessions.map(({ label }) => label)).toEqual(["Main chat"]);
});

it.each([false, undefined])(
  "uses explicit desktop presentation for the palette delta: %s",
  async (mobile) => {
    const { menu } = await menuFixture(mobile);
    expect(Boolean(menu.querySelector('[value="open-command-palette"]'))).toBe(
      mobile === undefined,
    );
    expect(menu.querySelector('[value="rename"]')?.textContent).toContain("Rename…");
    expect(menu.querySelector('[value="mobile-copy"]')).toBeNull();
  },
);

it.each([false, true])(
  "keeps the gated Speech bubbles preference reachable in mobile Advanced: %s",
  async (enabled) => {
    const { menu, open, close } = await menuFixture(true);
    const onSettingsChange = vi.fn();
    menu.bubbleModeEnabled = enabled;
    menu.session = { ...menu.session, target: { key: "agent:main:testing" } };
    menu.onSettingsChange = onSettingsChange;
    await menu.updateComplete;
    menu.querySelector<HTMLButtonElement>('[value="mobile-advanced"]')!.click();
    flush();
    const page = open.mock.calls[0]![0];
    menu.mobilePageOpen = true;
    const mounted = mountSolid(() => page.content);
    flush();
    const conversation = mounted.container.querySelector("section")!;
    const bubbles = [...conversation.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Speech bubbles",
    );
    expect(Boolean(bubbles)).toBe(enabled);
    if (bubbles) {
      bubbles.click();
      expect(onSettingsChange).toHaveBeenCalledExactlyOnceWith({
        chatBubbleSessionKeys: ["agent:main:testing"],
        chatBubbleDisabledSessionKeys: undefined,
      });
    } else {
      expect(onSettingsChange).not.toHaveBeenCalled();
    }
    expect(close).not.toHaveBeenCalled();
  },
);

it("dismisses the controlled Advanced page after a fork action", async () => {
  const { menu, open, close, onAction } = await menuFixture(true);
  menu.forkDisabled = false;
  await menu.updateComplete;
  menu.querySelector<HTMLButtonElement>('[value="mobile-advanced"]')!.click();
  flush();
  const page = open.mock.calls[0]![0];
  menu.mobilePageOpen = true;
  const mounted = mountSolid(() => page.content);
  flush();
  const fork = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === "Fork session",
  );
  expect(fork?.disabled).toBe(false);
  fork!.click();
  expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: "fork" });
  expect(close).toHaveBeenCalledOnce();
});

it("closes the originating split pane from mobile Advanced without exposing legacy View", async () => {
  const first = await menuFixture(true);
  const second = await menuFixture(true);
  const focusedAtClose: (Element | null)[] = [];
  const onClosePane = vi.fn(() => {
    focusedAtClose.push(document.activeElement);
  });
  const trigger = second.menu.querySelector<HTMLButtonElement>(
    ".chat-header-session-menu__trigger",
  )!;
  second.close.mockImplementation(() => trigger.focus());
  const secondLayout = {
    paneId: "pane-second",
    narrow: true,
    mobile: true,
    actionsDisabled: true,
    onClosePane,
  };
  first.menu.viewActions = chatPaneLayoutModel({
    ...secondLayout,
    paneId: "pane-first",
    actionsDisabled: false,
  }).allActions;
  second.menu.viewActions = chatPaneLayoutModel(secondLayout).allActions;
  second.menu.deleteAllowed = true;
  await second.menu.updateComplete;
  expect(second.menu.querySelector('[value="compact:open-view"]')).toBeNull();
  second.menu.querySelector<HTMLButtonElement>('[value="mobile-advanced"]')!.click();
  flush();
  const page = second.open.mock.calls[0]![0];
  second.menu.mobilePageOpen = true;
  const mounted = mountSolid(() => page.content);
  flush();
  const session = () =>
    [...mounted.container.querySelectorAll("section")].find(
      (section) => section.querySelector("h3")?.textContent === "Session",
    )!;
  const closePaneButton = () =>
    [...session().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Close pane",
    )!;
  expect(closePaneButton()).toBeDefined();
  expect(closePaneButton().disabled).toBe(true);
  closePaneButton().click();
  expect(onClosePane).not.toHaveBeenCalled();
  expect(second.close).not.toHaveBeenCalled();

  secondLayout.actionsDisabled = false;
  second.menu.viewActions = chatPaneLayoutModel(secondLayout).allActions;
  await second.menu.updateComplete;
  flush();
  const labels = [...session().querySelectorAll("button")].map((button) =>
    button.textContent?.trim(),
  );
  expect(labels).toContain("Delete");
  expect(labels.indexOf("Close pane")).toBeLessThan(labels.indexOf("Delete"));
  expect(closePaneButton().disabled).toBe(false);
  closePaneButton().focus();
  closePaneButton().click();
  expect(onClosePane).toHaveBeenCalledExactlyOnceWith("pane-second");
  expect(focusedAtClose).toEqual([trigger]);
  expect(second.close).toHaveBeenCalledOnce();
  expect(first.close).not.toHaveBeenCalled();
  expect(first.onAction).not.toHaveBeenCalled();
  expect(second.onAction).not.toHaveBeenCalled();
});

it("omits pane closure from mobile Advanced for a single pane", async () => {
  const { menu, open } = await menuFixture(true);
  menu.viewActions = chatPaneLayoutModel({
    paneId: "only-pane",
    narrow: true,
    mobile: true,
  }).allActions;
  await menu.updateComplete;
  menu.querySelector<HTMLButtonElement>('[value="mobile-advanced"]')!.click();
  flush();
  menu.mobilePageOpen = true;
  const mounted = mountSolid(() => open.mock.calls[0]![0].content);
  flush();
  expect(mounted.container.textContent).not.toContain("Close pane");
  expect(menu.querySelector('[value="compact:open-view"]')).toBeNull();
});

it.each(["keyboard", "pointer", "close", "suspend", "newer focus", "dispose"] as const)(
  "only consumes the current native appearance keyboard request: %s",
  async (entry) => {
    const { menu, currentPage, close, setCurrentPage, setPresented } = await menuFixture(true);
    const mounted = mountSolid(() => (
      <Show when={currentPage()} keyed>
        {(page) => page.content}
      </Show>
    ));
    menu.querySelector<HTMLButtonElement>('[value="mobile-advanced"]')!.click();
    flush();
    const appearance = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Icon & color",
    )!;
    const advancedPage = currentPage()!;
    appearance.focus();
    appearance.dispatchEvent(
      new MouseEvent("click", { bubbles: true, detail: entry === "pointer" ? 1 : 0 }),
    );
    const newer = document.createElement("button");
    document.body.append(newer);
    if (entry === "close") {
      close();
    } else if (entry === "suspend") {
      setPresented(false);
    } else if (entry === "newer focus") {
      newer.focus();
    } else if (entry === "dispose") {
      menu.remove();
    }
    flush();
    const firstColor =
      mounted.container.querySelector<HTMLButtonElement>('[aria-label="No color"]');
    if (entry === "keyboard") {
      expect(firstColor).not.toBeNull();
      expect(document.activeElement).toBe(firstColor);
      const appearancePage = currentPage()!;
      newer.focus();
      setCurrentPage(advancedPage);
      flush();
      expect(mounted.container.contains(appearance)).toBe(true);
      setCurrentPage(appearancePage);
      flush();
      expect(mounted.container.querySelector('[aria-label="No color"]')).toBe(firstColor);
      expect(document.activeElement).toBe(newer);
    } else {
      expect(document.activeElement).not.toBe(firstColor);
      if (entry === "suspend") {
        expect(firstColor?.isConnected).toBe(true);
        setPresented(true);
        flush();
        expect(document.activeElement).not.toBe(firstColor);
      }
      if (entry === "newer focus") {
        expect(document.activeElement).toBe(newer);
      }
    }
  },
);

it("retains session actions while pane activity changes and applies current actions", async () => {
  const sessionMenuAction = chatPaneHeaderSessionMenu();
  const { container, update } = mountChatPaneHeader([], {
    narrow: true,
    mergedChrome: true,
    detailsControl: {
      mobile: true,
      mobileHost: createChatMobileHostFixture("session"),
      presentation: true,
      setRef: vi.fn(),
      elements: {},
      chat: undefined,
    },
    sessionMenuAction,
  });
  const menu = container.querySelector("openclaw-chat-header-session-menu")!;
  await menu.updateComplete;
  expect(menu.openMenu()).toBe(true);
  await import("./chat-header-session-menu-content.tsx");
  await waitForSolid(() => expect(menu.querySelector('[value="mobile-copy"]')).not.toBeNull());
  const panel = menu.querySelector(".chat-header-session-menu__panel")!;
  const observer = new MutationObserver(() => {});
  observer.observe(panel, { childList: true, subtree: true });
  update({ runningSubagentCount: 1 });
  const records = observer.takeRecords();
  observer.disconnect();
  expect(records).toHaveLength(0);
  const onActivate = vi.fn();
  update({
    sessionMenuAction: {
      ...sessionMenuAction,
      sessionActions: [{ id: "example", label: "Example", icon: "plug", onActivate }],
    },
  });
  await menu.updateComplete;
  menu.querySelector<HTMLButtonElement>('[value="quick:example"]')!.click();
  expect(onActivate).toHaveBeenCalledOnce();
});

it("retains noncompact menu graphics on unrelated updates with Speech bubbles enabled", async () => {
  const { menu } = await menuFixture(false);
  menu.compact = false;
  menu.bubbleModeEnabled = true;
  menu.session = { ...menu.session, target: { key: "agent:main:testing" } };
  await menu.updateComplete;
  flush();
  const panel = menu.querySelector(".chat-header-session-menu__panel")!;
  const graphics = [...panel.querySelectorAll("svg")];
  expect(graphics.length).toBeGreaterThan(0);
  const observed: MutationRecord[] = [];
  const observer = new MutationObserver((records) => observed.push(...records));
  observer.observe(panel, { childList: true, subtree: true });
  const onSettingsChange = vi.fn();
  menu.onSettingsChange = onSettingsChange;
  await menu.updateComplete;
  flush();
  const records = [...observed, ...observer.takeRecords()];
  observer.disconnect();
  expect(records).toHaveLength(0);
  const current = [...panel.querySelectorAll("svg")];
  expect(current.length).toBe(graphics.length);
  for (const [index, graphic] of current.entries()) {
    expect(graphic).toBe(graphics[index]);
  }
  const view = await openSubmenu(panel, "View");
  view.querySelector<HTMLButtonElement>('[value="view:speech-bubbles"]')!.click();
  expect(onSettingsChange).toHaveBeenCalledExactlyOnceWith({
    chatBubbleSessionKeys: ["agent:main:testing"],
    chatBubbleDisabledSessionKeys: undefined,
  });
});
