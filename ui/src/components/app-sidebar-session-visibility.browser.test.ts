import { beforeAll, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { installRunAnimationSync } from "../lib/run-animation-sync.ts";
import {
  mountRoster,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import {
  createGateway,
  createSessionState,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import "../test-helpers/load-styles.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";

const rosterView = vi.hoisted(() => Promise.withResolvers<void>());
vi.mock("./sidebar-agent-roster.tsx", async (importOriginal) => {
  await rosterView.promise;
  return importOriginal<typeof import("./sidebar-agent-roster.tsx")>();
});

setupSidebarTest();
beforeAll(installRunAnimationSync);
beforeAll(() => vi.importActual("/src/components/sidebar-agent-roster.tsx"));

it.each(["pointermove", "pointerdown"])(
  "keeps the hit target through live activity after %s without retaining removed sessions",
  async (start) => {
    const keys = ["agent:main:alpha", "agent:main:beta", "agent:main:gamma"];
    const harness = createSessionsHarness("main", keys);
    const { sidebar } = await mountSidebar(
      createGateway(createTestGatewayClient(async () => ({}))),
      harness.sessions,
    );
    sizeSidebar(sidebar, 600);
    sidebar.setSessionSortMode("updated");
    const links = () => [
      ...sidebar.querySelectorAll<HTMLAnchorElement>(".sidebar-recent-session__link"),
    ];
    await waitForSolid(() => expect(links()).toHaveLength(3));
    const [target, middle, neighbor] = links();
    const clickLink = (link: HTMLAnchorElement, init: MouseEventInit) =>
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    clickLink(target!, { altKey: true });
    const pointer = (type: string) =>
      target!.dispatchEvent(
        new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1 }),
      );
    pointer(start);
    const next = createSessionState("main", keys);
    const key = neighbor!.closest<HTMLElement>("[data-session-key]")!.dataset.sessionKey;
    Object.assign(
      next.result!.sessions.find((row) => row.key === key)!,
      {
        lastActivityAt: Date.now(),
        displayName: "New activity",
      },
    );
    harness.publishList(next);
    await waitForSolid(() => expect(neighbor!.textContent).toContain("New activity"));
    expect(links()[0]).toBe(target);
    if (start === "pointerdown") {
      clickLink(neighbor!, { shiftKey: true });
      await waitForSolid(() =>
        expect(middle!.closest(".sidebar-recent-session--selected")).not.toBeNull(),
      );
      expect(sidebar.selectedSessionKeys.size).toBe(3);
    } else {
      pointer("pointercancel");
    }
    await waitForSolid(() => expect(links()[0]).toBe(neighbor));
    target!.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerType: "touch" }),
    );
    harness.publishList(createSessionState("main", [key!]));
    await waitForSolid(() => expect(target!.isConnected).toBe(false));
    expect(links()).toEqual([neighbor]);
    const activate = vi.fn();
    neighbor!.addEventListener("click", activate);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    neighbor!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(activate).not.toHaveBeenCalled();
  },
);

it("windows operator-shaped categories without mounting overscan in offscreen sections", async () => {
  const groups = Array.from({ length: 97 }, (_, index) => `Category ${index}`);
  const harness = createSessionsHarness("main", []);
  const state = createSessionState(
    "main",
    Array.from({ length: 194 }, (_, index) => `agent:main:category-${index}`),
  );
  state.result!.sessions.forEach((row, index) => {
    Object.assign(row, { category: groups[Math.floor(index / 2)], createdAt: 1000 - index });
  });
  harness.publishList({
    ...state,
    groups,
    groupSettings: groups.map((name, position) => ({ name, position })),
    sectionOrder: groups.map((name) => `category:${name}`),
  });
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    harness.sessions,
  );
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  sidebar.sessionsGrouping = "category";
  sidebar.sessionsShowPreview = false;
  owner.setSessionsEmptyGroupsMode("always");
  owner.sessionOrganizer.saveCollapsedSessionSections(
    new Set(groups.slice(-5).map((name) => `category:${name}`)),
  );
  const scroller = sizeSidebar(sidebar, 900);
  const row = (index: number) =>
    sidebar.querySelector<HTMLElement>(`[data-session-key="agent:main:category-${index}"]`);
  const bounded = () =>
    expect(sidebar.querySelectorAll("[data-session-key]").length).toBeLessThanOrEqual(
      Math.ceil(scroller.clientHeight / 32) + 5,
    );
  await waitForSolid(() => {
    expect(sidebar.querySelectorAll('[data-session-section^="category:"]')).toHaveLength(97);
    expect(row(0)).not.toBeNull();
    bounded();
  });
  const height = scroller.scrollHeight;
  row(0)!
    .querySelector<HTMLAnchorElement>("a")!
    .dispatchEvent(new MouseEvent("click", { altKey: true, bubbles: true, cancelable: true }));
  scroller.scrollTop = height;
  scroller.dispatchEvent(new Event("scroll"));
  await waitForSolid(() => {
    expect(row(183)).not.toBeNull();
    expect(row(0)?.classList.contains("sidebar-recent-session--selected")).toBe(true);
    expect(row(184)).toBeNull();
    bounded();
  });
  expect(scroller.scrollHeight).toBe(height);
});

const agents = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender" as const,
  agents: [{ id: "main", name: "Main" }],
};
const ring = (row: HTMLElement) => row.querySelector<HTMLElement>(".session-glyph__ring")!;
const trace = (row: HTMLElement) => row.querySelector<HTMLElement>(".session-glyph__trace-run")!;
const indicatorSelector = ".session-glyph__ring, .session-glyph__trace-run:first-of-type";
const owner = { actor: { type: "human", id: "ada", label: "Ada" } } as const;
const pair: Pick<GatewaySessionRow, "owner" | "participants" | "participantCount"> = {
  owner,
  participants: [{ identity: { type: "profile", id: "bob" }, label: "Bob" }],
  participantCount: 1,
};
function sizeSidebar(sidebar: Parameters<typeof settleRoster>[0], height: number) {
  sidebar.style.cssText = `display:block;position:fixed;inset:0 auto auto 0;width:280px;height:${height}px`;
  const scroller = sidebar.querySelector<HTMLElement>(".sidebar-shell__body")!;
  scroller.style.cssText = "height:600px;flex:none;overflow:auto";
  return scroller;
}
async function revealPages(sidebar: Parameters<typeof settleRoster>[0]) {
  for (let page = 0; page < 2; page++) {
    sidebar.querySelector<HTMLButtonElement>(".sidebar-session-pagination__button")!.click();
    await settleRoster(sidebar);
  }
}
function runState(
  extra: Partial<GatewaySessionRow> | ((index: number) => Partial<GatewaySessionRow>),
  count = 301,
) {
  const state = createSessionState(
    "main",
    Array.from({ length: count }, (_, i) => `agent:main:run-${i}`),
  );
  state.result!.sessions.forEach((row, index) => {
    const running = index === 0 || (index >= 20 && index < 30);
    Object.assign(row, {
      createdAt: 1000 - index,
      hasActiveRun: running,
      status: running ? "running" : "done",
      ...(typeof extra === "function" ? extra(index) : extra),
    });
  });
  return state;
}

it.each([32, 44])(
  "restores offscreen session content and rests offscreen rings with %i px rows",
  async (rowFloor) => {
    const harness = createSessionsHarness("main", []);
    const rows = runState({ icon: "🦞" });
    rows.result!.owners = [
      { type: "human", id: "ada", label: "Ada" },
      { type: "human", id: "bob", label: "Bob" },
    ];
    const { sidebar, provider } = await mountSidebar(
      createGateway({} as GatewayBrowserClient),
      harness.sessions,
    );
    sidebar.setSessionSortMode("created");
    const scroller = sizeSidebar(sidebar, 240);
    sidebar
      .querySelector<HTMLElement>(".sidebar-shell")!
      .style.setProperty("--sidebar-session-row-floor", `${rowFloor}px`);
    harness.publishList(rows);
    await settleRoster(sidebar);
    await revealPages(sidebar);
    const row = (index: number) =>
      sidebar.querySelector<HTMLElement>(`[data-session-key="agent:main:run-${index}"]`);
    await waitForSolid(() => {
      expect(row(0)).not.toBeNull();
      expect(row(0)!.getBoundingClientRect().height).toBe(rowFloor);
      expect(row(1)!.getBoundingClientRect().top - row(0)!.getBoundingClientRect().top).toBe(
        rowFloor,
      );
      expect(row(29)).toBeNull();
      expect(sidebar.querySelectorAll("[data-session-key]").length).toBeLessThan(40);
    });
    const first = row(0)!;
    const totalHeight = scroller.scrollHeight;
    scroller.scrollTop = 25 * (rowFloor + 2);
    scroller.dispatchEvent(new Event("scroll"));
    await waitForSolid(() => {
      expect(row(0)).toBeNull();
      expect(row(29)).not.toBeNull();
    });
    expect(first.isConnected).toBe(false);
    expect(scroller.scrollHeight).toBe(totalHeight);
    scroller.tabIndex = -1;
    scroller.focus({ preventScroll: true });
    expect(document.hasFocus()).toBe(true);
    const { top, bottom } = scroller.getBoundingClientRect();
    const marks = (inView: boolean) =>
      [...sidebar.querySelectorAll(".session-glyph__ring, .session-glyph__trace")]
        .filter((element) => {
          const box = element.getBoundingClientRect();
          return (box.bottom > top && box.top < bottom) === inView;
        })
        .map((element) => element.getAnimations({ subtree: true })[0]!);
    const times = (inView: boolean) => marks(inView).map((mark) => Number(mark.currentTime));
    await expect
      .poll(() => marks(false).every((mark) => mark.playState === "paused" && !mark.pending))
      .toBe(true);
    const [shown] = times(true);
    const hidden = times(false);
    expect(hidden.length).toBeGreaterThan(0);
    await expect.poll(() => times(true)[0], { timeout: 3000 }).toBeGreaterThan(shown! + 100);
    expect(times(false)).toEqual(hidden);
    const updateRows = async (patch: Partial<GatewaySessionRow>) => {
      const result = harness.sessions.state.result!;
      harness.publishList({
        result: {
          ...result,
          sessions: result.sessions.map((session) => Object.assign({}, session, patch)),
        },
      });
      await settleRoster(sidebar);
    };
    await updateRows({ status: "queued" });
    await waitForSolid(() =>
      expect(ring(row(29)!).classList.contains("session-glyph__ring--queued")).toBe(true),
    );
    expect(getComputedStyle(ring(row(29)!)).animationName).toBe("none");
    await updateRows({ status: "running", icon: "", ...pair });
    await waitForSolid(() =>
      expect(trace(row(29)!).getAnimations({ subtree: true })).toHaveLength(1),
    );
    await expect.poll(() => marks(false).map((mark) => mark.playState)).toContain("paused");
    await expect.poll(() => marks(true).map((mark) => mark.playState)).toContain("running");
    const viewportTop = scroller.getBoundingClientRect().top;
    const anchor = [...sidebar.querySelectorAll<HTMLElement>("[data-session-key]")].find(
      (element) => element.getBoundingClientRect().top >= viewportTop,
    )!;
    const anchorKey = anchor.dataset.sessionKey;
    const anchorOffset = anchor.getBoundingClientRect().top - viewportTop;
    sidebar.navigationView = "automations";
    await settleRoster(sidebar);
    sidebar.navigationView = "sessions";
    await settleRoster(sidebar);
    await waitForSolid(() => {
      const restored = sidebar.querySelector<HTMLElement>(`[data-session-key="${anchorKey}"]`);
      expect(restored).not.toBeNull();
      expect(
        Math.abs(restored!.getBoundingClientRect().top - viewportTop - anchorOffset),
      ).toBeLessThan(1);
    });
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await waitForSolid(() => expect(row(0)).not.toBeNull());
    expect(trace(row(0)!).getAnimations({ subtree: true })).toHaveLength(1);
    await updateRows({ hasActiveRun: false, status: "done" });
    expect(sidebar.querySelector(indicatorSelector)).toBeNull();
    await updateRows({ hasActiveRun: true, status: "running" });
    sidebar.remove();
    await sidebar.updateComplete;
    provider.append(sidebar.hostElement);
    await settleRoster(sidebar);
    sizeSidebar(sidebar, 240);
    await waitForSolid(() => expect(row(0)).not.toBeNull());
  },
);

it("keeps nested chats and the scroll position still while a chat below them is pressed", async () => {
  const parent = "agent:main:run-0";
  const child = (id: number) => `agent:main:child-${id}`;
  const publication = (hiddenActivity: number) => {
    const state = runState(
      (index) => ({
        hasActiveRun: false,
        status: "done",
        lastActivityAt: 1000 - index,
        ...(index === 0 && { childSessions: [1, 2, 3, 4, 5].map(child) }),
      }),
      30,
    );
    state.result!.sessions.push(
      ...[1, 2, 3, 4, 5].map((id) => ({
        key: child(id),
        kind: "direct" as const,
        spawnedBy: parent,
        updatedAt: 1,
        lastActivityAt: id === 5 ? hiddenActivity : 100 - id,
        lastMessagePreview: id === 5 ? "Two lines tall" : undefined,
      })),
    );
    return state;
  };
  const harness = createSessionsHarness("main", []);
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    harness.sessions,
  );
  sidebar.sessionsShowPreview = true;
  sidebar.setSessionSortMode("updated");
  const scroller = sizeSidebar(sidebar, 240);
  scroller.style.height = "360px";
  harness.publishList(publication(1));
  await settleRoster(sidebar);
  const row = (key: string) => sidebar.querySelector<HTMLElement>(`[data-session-key="${key}"]`);
  await waitForSolid(() => expect(row(parent)).not.toBeNull());
  sidebar.querySelector<HTMLButtonElement>(`[data-child-session-toggle="${parent}"]`)!.click();
  const pointer = (type: string) =>
    row("agent:main:run-3")!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, isPrimary: true }),
    );
  const pressThroughActivity = async () => {
    await waitForSolid(() => expect(row("agent:main:run-3")).not.toBeNull());
    await settleRoster(sidebar);
    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
    pointer("pointerdown");
    const position = () => [
      scroller.scrollTop,
      row("agent:main:run-3")!.getBoundingClientRect().top,
    ];
    const before = position();
    harness.publishList(publication(5000));
    await settleRoster(sidebar);
    expect(position()).toEqual(before);
  };
  await waitForSolid(() => expect(row(child(4))).not.toBeNull());
  await pressThroughActivity();
  expect(row(child(4))).not.toBeNull();
  expect(row(child(5))).toBeNull();
  pointer("pointercancel");
  await waitForSolid(() => expect(row(child(5))).not.toBeNull());
  expect(row(child(4))).toBeNull();
  harness.publishList(publication(1));
  await waitForSolid(() => expect(row(child(4))).not.toBeNull());
  scroller.scrollTop = 270;
  await waitForSolid(() => expect(row(parent)).toBeNull());
  await pressThroughActivity();
});

it.each([
  { promoted: [25], stationary: 26, shift: 0 },
  { promoted: [25, 40], stationary: 26, shift: 1 },
  { promoted: [25, 26], stationary: 27, shift: 0 },
  { promoted: [25, 27], stationary: 26, shift: 1 },
  { promoted: [25, 40, 26], stationary: 27, shift: 1 },
])(
  "keeps neighboring chats in view across promotion and remount ($promoted)",
  async ({ promoted, stationary, shift }) => {
    const harness = createSessionsHarness("main", []);
    const { sidebar } = await mountSidebar(
      createGateway(createTestGatewayClient(async () => ({}))),
      harness.sessions,
    );
    sidebar.setSessionSortMode("updated");
    const scroller = sizeSidebar(sidebar, 240);
    const publish = (order: number[] = []) =>
      harness.publishList(
        runState((index) => {
          const rank = order.indexOf(index);
          return {
            hasActiveRun: false,
            status: "done",
            lastActivityAt: rank < 0 ? 1000 - index : 5000 - rank,
          };
        }),
      );
    const row = (index: number) =>
      sidebar.querySelector<HTMLElement>(`[data-session-key="agent:main:run-${index}"]`);
    publish();
    await settleRoster(sidebar);
    await revealPages(sidebar);
    const top = scroller.getBoundingClientRect().top;
    const first = row(0)!.getBoundingClientRect();
    scroller.scrollTop = first.top - top + first.height * 25 + 8;
    await waitForSolid(() => expect(row(25)!.getBoundingClientRect().top).toBeCloseTo(top - 8, 0));
    const before = row(stationary)!.getBoundingClientRect().top;
    const offset = scroller.scrollTop + shift * first.height;
    publish(promoted);
    await settleRoster(sidebar);
    await waitForSolid(() => {
      expect(row(25)).toBeNull();
      expect(scroller.scrollTop).toBeCloseTo(offset, 0);
      expect(row(stationary)?.getBoundingClientRect().top).toBeCloseTo(before, 0);
    });
    sidebar.navigationView = "automations";
    await settleRoster(sidebar);
    sidebar.navigationView = "sessions";
    await settleRoster(sidebar);
    await waitForSolid(() => {
      expect(scroller.scrollTop).toBeCloseTo(offset, 0);
      expect(row(stationary)?.getBoundingClientRect().top).toBeCloseTo(before, 0);
    });
    scroller.scrollTop = 0;
    await waitForSolid(() => {
      const order = [...promoted, 0];
      for (const [rank, index] of promoted.entries()) {
        expect(row(index)!.getBoundingClientRect().top).toBeLessThan(
          row(order[rank + 1]!)!.getBoundingClientRect().top,
        );
      }
    });
  },
);

it("keeps a pressed chat still when another group above it changes order", async () => {
  const publication = (active: Partial<Record<number, number>>, preview?: string) => {
    const state = runState(
      (index) => ({
        category: index < 15 ? "Near" : "Far",
        hasActiveRun: false,
        status: "done",
        lastActivityAt: active[index] ?? 1000 - index,
        lastMessagePreview: index === 2 ? preview : undefined,
      }),
      30,
    );
    state.groups = ["Near", "Far"];
    state.sectionOrder = ["category:Near", "category:Far"];
    return state;
  };
  const harness = createSessionsHarness("main", []);
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    harness.sessions,
  );
  sidebar.sessionsShowPreview = true;
  sidebar.setSessionSortMode("updated");
  sidebar.sessionsGrouping = "category";
  const scroller = sizeSidebar(sidebar, 240);
  scroller.style.height = "360px";
  harness.publishList(publication({}));
  await settleRoster(sidebar);
  const target = () => sidebar.querySelector<HTMLElement>('[data-session-key="agent:main:run-16"]');
  const position = () => target()!.getBoundingClientRect().top;
  scroller.scrollTop = 270;
  await waitForSolid(() => expect(target()).not.toBeNull());
  await settleRoster(sidebar);
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  const pointer = (type: string) =>
    target()!.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true }));
  pointer("pointerdown");
  const before = position();
  for (const next of [
    publication({ 12: 5000 }),
    publication({ 12: 5000 }, "Two lines tall"),
    publication({ 12: 5000, 20: 6000 }, "Two lines tall"),
  ]) {
    harness.publishList(next);
    await settleRoster(sidebar);
    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
    expect(position()).toBe(before);
  }
  pointer("pointercancel");
  await waitForSolid(() => expect(position()).not.toBe(before));
});

async function mountTwoGroups(near: number, far: number, scrollTop: number, pressed: string) {
  const publication = (nearCount: number, farCount: number, preview?: string) => {
    const state = createSessionState("main", [
      ...Array.from({ length: nearCount }, (_, index) => `agent:main:near-${index}`),
      ...Array.from({ length: farCount }, (_, index) => `agent:main:far-${index}`),
    ]);
    state.result!.sessions.forEach((row, index) => {
      Object.assign(row, {
        category: index < nearCount ? "Near" : "Far",
        lastActivityAt: 1000 - index,
        lastMessagePreview: row.key === "agent:main:near-2" ? preview : undefined,
      });
    });
    state.groups = ["Near", "Far"];
    state.sectionOrder = ["category:Near", "category:Far"];
    return state;
  };
  const harness = createSessionsHarness("main", []);
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    harness.sessions,
  );
  sidebar.sessionsShowPreview = true;
  sidebar.setSessionSortMode("updated");
  sidebar.sessionsGrouping = "category";
  const scroller = sizeSidebar(sidebar, 240);
  scroller.style.height = "360px";
  const publish = async (...state: Parameters<typeof publication>) => {
    harness.publishList(publication(...state));
    await settleRoster(sidebar);
    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  };
  await publish(near, far);
  const target = () =>
    sidebar.querySelector<HTMLElement>(`[data-session-key="agent:main:${pressed}"]`);
  scroller.scrollTop = scrollTop;
  await waitForSolid(() => expect(target()).not.toBeNull());
  await publish(near, far);
  target()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
  return { publish, scroller, target };
}

it.each([
  { change: "a group above the viewport loses a chat", at: 560, near: 14 },
  { change: "a group above ends in view and loses a chat", at: 1000, far: 6, near: 14 },
  { change: "a group above in view gains a chat", at: 330, near: 16 },
  {
    change: "a chat above it in its own group gains a preview",
    at: 270,
    pressed: "near-12",
    preview: "Two lines tall",
  },
])("keeps a pressed chat still when $change", async (options) => {
  const { at, near = 15, far = 25, pressed = "far-3", preview } = options;
  const { publish, scroller, target } = await mountTwoGroups(15, far, at, pressed);
  const { scrollHeight } = scroller;
  const { top } = target()!.getBoundingClientRect();
  await publish(near, far, preview);
  expect(scroller.scrollHeight).not.toBe(scrollHeight);
  expect(target()!.getBoundingClientRect().top).toBe(top);
});

it("keeps a pressed chat still when the layout moves again before a correction's scroll event", async () => {
  const { publish, scroller, target } = await mountTwoGroups(15, 25, 560, "far-3");
  scroller.style.overflowAnchor = "none";
  const { top } = target()!.getBoundingClientRect();
  let moved = false;
  const moveAgain = () => {
    moved = true;
    scroller.querySelector<HTMLElement>("[data-session-section]")!.style.marginTop = "20px";
  };
  scroller.addEventListener("scroll", moveAgain, { capture: true, once: true });
  await publish(14, 25);
  expect(moved).toBe(true);
  await publish(14, 24);
  expect(target()!.getBoundingClientRect().top).toBe(top);
});

it("keeps the new position when the list updates after scrolling from a pressed chat", async () => {
  const { publish, scroller } = await mountTwoGroups(15, 25, 560, "far-3");
  const scrolled = new Promise((resolve) => {
    scroller.addEventListener("scroll", resolve, { once: true });
  });
  scroller.scrollTop = 680;
  await scrolled;
  await publish(15, 24);
  expect(scroller.scrollTop).toBe(680);
});

it("does not jump when the pressed chat was the only one in its group", async () => {
  const { publish, scroller, target } = await mountTwoGroups(25, 1, 1000, "far-0");
  await publish(25, 0);
  expect(target()).toBeNull();
  expect(scroller.scrollTop).toBeCloseTo(scroller.scrollHeight - scroller.clientHeight, 0);
});

it("omits offscreen categories while retaining selected rows across scrolling", async () => {
  const harness = createSessionsHarness("main", []);
  const state = runState(
    (index) => ({ category: index < 10 ? "Near" : "Far", hasActiveRun: false, status: "done" }),
    20,
  );
  state.groups = ["Near", "Far"];
  state.sectionOrder = ["category:Near", "category:Far"];
  const { sidebar } = await mountSidebar(
    createGateway({} as GatewayBrowserClient),
    harness.sessions,
  );
  sidebar.setSessionSortMode("created");
  const scroller = sizeSidebar(sidebar, 240);
  scroller.style.height = "180px";
  sidebar.sessionsGrouping = "category";
  harness.publishList(state);
  await settleRoster(sidebar);
  const row = (index: number) =>
    sidebar.querySelector<HTMLElement>(`[data-session-key="agent:main:run-${index}"]`);
  await waitForSolid(() => expect(row(0)).not.toBeNull());
  const far = sidebar.querySelector<HTMLElement>('[data-session-section="category:Far"]')!;
  expect(far.getBoundingClientRect().top).toBeGreaterThan(
    scroller.getBoundingClientRect().bottom + 64,
  );
  expect(far.querySelector("[data-session-key]")).toBeNull();
  const height = scroller.scrollHeight;
  scroller.scrollTop = height;
  scroller.dispatchEvent(new Event("scroll"));
  await waitForSolid(() => expect(row(16)).not.toBeNull());
  const selected = row(16)!;
  sidebar.handleSessionRowClick(
    new MouseEvent("click", { altKey: true }),
    sidebar.findSidebarMenuSessionByKey("agent:main:run-16")!,
  );
  await waitForSolid(() =>
    expect(selected.classList.contains("sidebar-recent-session--selected")).toBe(true),
  );
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll"));
  await waitForSolid(() => {
    expect(row(0)).not.toBeNull();
    expect(row(16)).toBe(selected);
    expect(far.querySelectorAll("[data-session-key]")).toHaveLength(1);
    expect(scroller.scrollHeight).toBe(height);
  });
});

it.each(["chip", "roster"] as const)(
  "preserves running animations through %s refreshes",
  async (mode) => {
    const variants: Partial<GatewaySessionRow>[] = [{}, { icon: "🦞" }, { owner }, pair];
    const roster = runState(
      (index) => ({
        label: `Run ${index}`,
        agentId: "main",
        isMain: false,
        hasActiveRun: true,
        status: "running",
        ...variants[index],
      }),
      4,
    );
    const {
      sidebar,
      sessions: harness,
      result,
      context,
    } = await mountRoster(agents, roster.result!.sessions);
    const scroller = sizeSidebar(sidebar, 900);
    let earlyGroups: Element[] = [];
    if (mode === "roster") {
      sidebar.sessionOrganizer.saveCollapsedSessionSections(new Set(["agent:main:recent"]));
      const frames: FrameRequestCallback[] = [];
      const heldFrames = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockImplementation((callback) => frames.push(callback));
      sidebar.sidebarAgentsMode = mode;
      await waitForSolid(() =>
        expect(rosterActivityStore(context).snapshot.result?.sessions).toHaveLength(4),
      );
      rosterView.resolve();
      await waitForSolid(() =>
        expect(sidebar.querySelector("openclaw-sidebar-agent-roster")).not.toBeNull(),
      );
      earlyGroups = [...sidebar.querySelectorAll("[data-agent-group]")];
      heldFrames.mockRestore();
      frames.forEach((callback) => requestAnimationFrame(callback));
    }
    sidebar.sidebarAgentsMode = mode;
    await settleRoster(sidebar);
    expect(earlyGroups.every((group) => group.isConnected)).toBe(true);
    const indicators = () => [
      ...sidebar.querySelectorAll<HTMLElement>(
        mode === "chip"
          ? `.sidebar-recent-session :is(${indicatorSelector})`
          : `.sidebar-agent-roster__avatar :is(${indicatorSelector})`,
      ),
    ];
    await waitForSolid(() => expect(indicators()).toHaveLength(mode === "chip" ? 4 : 1));
    const original = indicators();
    if (mode === "roster") {
      const aggregate = original[0]!.closest<HTMLElement>(".session-row-host")!;
      expect(aggregate.closest('[data-agent-group="main"]')).not.toBeNull();
      expect(aggregate.querySelector("[data-session-key]")).toBeNull();
      expect(aggregate.getBoundingClientRect().bottom).toBeLessThan(
        scroller.getBoundingClientRect().bottom,
      );
    }
    const rowSelector = ".session-row-host";
    const originalRows = original.map((element) => element.closest<HTMLElement>(rowSelector)!);
    const keys = original.map((element) =>
      mode === "chip"
        ? element.closest<HTMLElement>("[data-session-key]")!.dataset.sessionKey
        : element.closest<HTMLElement>("[data-agent-group]")!.dataset.agentGroup,
    );
    const animations = original.map((element) => element.getAnimations({ subtree: true })[0]!);
    expect(animations.every(Boolean)).toBe(true);
    animations.forEach((animation) => {
      animation.pause();
      animation.currentTime = 500;
    });
    for (let update = 1; update <= 3; update++) {
      const refreshed = {
        ...result,
        sessions: roster.result!.sessions.map((row, index) =>
          Object.assign({}, row, {
            label: row.label + " " + update,
            updatedAt: 1000 + update + index,
            lastMessagePreview: "Progress update " + update,
          }),
        ),
      };
      result.sessions = refreshed.sessions;
      harness.publishList({ result: refreshed });
      if (mode === "roster") {
        await rosterActivityStore(context).refresh();
      }
      await settleRoster(sidebar);
      if (mode === "chip") {
        expect(sidebar.textContent).toContain("Run 0 " + update);
      }
      const current = keys.map((key) =>
        sidebar.querySelector<HTMLElement>(
          mode === "chip"
            ? `[data-session-key="${key}"] :is(${indicatorSelector})`
            : `[data-agent-group="${key}"] .sidebar-agent-roster__avatar :is(${indicatorSelector})`,
        )!,
      );
      expect(current).toHaveLength(mode === "chip" ? 4 : 1);
      current.forEach((element, index) => {
        const failureContext =
          element === original[index]
            ? undefined
            : JSON.stringify({
                mode,
                update,
                key: keys[index],
                originalConnected: original[index]?.isConnected,
                rowConnected: originalRows[index]?.isConnected,
                rowRetained: element?.closest(rowSelector) === originalRows[index],
              });
        expect(element, failureContext).toBe(original[index]);
        expect(element.getAnimations({ subtree: true })[0]).toBe(animations[index]);
        expect(animations[index]!.currentTime).toBe(500);
      });
    }
    result.sessions = result.sessions.map((row) => ({
      ...row,
      hasActiveRun: false,
      status: "done",
    }));
    harness.publishList({ result });
    if (mode === "roster") {
      await rosterActivityStore(context).refresh();
    }
    await settleRoster(sidebar);
    expect(indicators()).toHaveLength(0);
  },
);
