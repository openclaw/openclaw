import { expect, it } from "vitest";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { createGateway, createSessionsHarness, mountSidebar } from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import "../test-helpers/load-styles.ts";

setupSidebarTest();

it("keeps linked rows compact until previews appear and preserves measured two-line heights on layout invalidation", async () => {
  const keys = Array.from({ length: 8 }, (_, i) => `agent:main:telegram:group:sample:topic:${i}`);
  const sessions = createSessionsHarness("main", keys);
  sessions.sessions.state.result!.sessions.forEach((row, i) => {
    Object.assign(row, {
      label: `Channel conversation ${i}`,
      channel: "telegram",
      kind: "group",
      lastMessagePreview: `Message ${i}`,
    });
  });
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    sessions.sessions,
  );
  sidebar.style.cssText = "display:block;width:320px;height:600px";
  const scroller = sidebar.querySelector<HTMLElement>(".sidebar-shell__body")!;
  scroller.style.cssText = "height:500px;flex:none;overflow:auto";
  sidebar.connected = true;
  sidebar.sessionsShowPreview = false;
  const rows = () =>
    [...sidebar.querySelectorAll<HTMLElement>(".sidebar-recent-session")].toSorted(
      (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top,
    );
  const separated = () => {
    const mounted = rows();
    expect(mounted.length).toBeGreaterThan(1);
    expect(mounted).toHaveLength(keys.length);
    for (let i = 1; i < mounted.length; i++) {
      expect(mounted[i]!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        mounted[i - 1]!.getBoundingClientRect().bottom,
      );
    }
  };
  await waitForSolid(() => {
    separated();
    expect(sidebar.querySelectorAll(".session-source-icon")).toHaveLength(0);
    expect(rows().every((row) => row.getBoundingClientRect().height === 32)).toBe(true);
  });
  sidebar.sessionsShowSourceIcons = true;
  await waitForSolid(() => {
    expect(
      sidebar.querySelectorAll('.session-source-icon[aria-label="Linked to Telegram"]'),
    ).toHaveLength(keys.length);
    separated();
    expect(rows().every((row) => row.getBoundingClientRect().height === 32)).toBe(true);
  });
  sidebar.sessionsShowPreview = true;
  await waitForSolid(() => {
    expect(sidebar.querySelectorAll(".sidebar-recent-session__subtitle")).toHaveLength(keys.length);
    separated();
    expect(rows().every((row) => row.getBoundingClientRect().height === 44)).toBe(true);
  });
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  await waitForSolid(separated);
  const first = rows()[0]!;
  first.style.setProperty("--sidebar-session-row-min-height", "56px");
  await waitForSolid(() => {
    expect(first.getBoundingClientRect().height).toBe(56);
    separated();
  });
  const height = first.getBoundingClientRect().height;
  sidebar.style.setProperty("--control-ui-text-scale", "1.1");
  sidebar.style.width = "310px";
  first.querySelector<HTMLAnchorElement>("a")!.focus();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  separated();
  expect(rows()[0]).toBe(first);
  expect(first.getBoundingClientRect().height).toBe(height);

  const top = first.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const estimated = rows()[1]!.getBoundingClientRect().height;
  const boundary = top + estimated + (estimated + height) / 2;
  scroller.style.height = `${boundary}px`;
  await waitForSolid(() => expect(rows()).toHaveLength(4));
  scroller.style.height = `${boundary + height - estimated}px`;
  await waitForSolid(() => expect(rows()).toHaveLength(5));
});

it("drops offscreen live subtitle height when previews are disabled", async () => {
  const keys = Array.from({ length: 32 }, (_, i) => `agent:main:telegram:group:work:topic:${i}`);
  const sessions = createSessionsHarness("main", keys);
  for (const row of sessions.sessions.state.result!.sessions) {
    const runId = `run-${row.key}`;
    Object.assign(row, {
      channel: "telegram",
      kind: "group",
      lastMessagePreview: undefined,
      hasActiveRun: true,
      activeRunIds: [runId],
      status: "running",
      observerDigest: {
        runId,
        headline: "Reviewing source",
        health: "on-track",
        revision: 1,
        updatedAt: Date.now(),
      },
    });
  }
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    sessions.sessions,
  );
  sidebar.style.cssText = "display:block;width:300px;height:600px";
  const scroller = sidebar.querySelector<HTMLElement>(".sidebar-shell__body")!;
  scroller.style.cssText = "height:300px;flex:none;overflow:auto";
  sidebar.connected = true;
  sidebar.sessionsShowPreview = false;
  const list = sidebar.querySelector<HTMLElement>(".sidebar-session-window")!;
  const rows = () => list.querySelectorAll<HTMLElement>("[data-session-window-key]");
  await waitForSolid(() => {
    expect(rows().length).toBeLessThan(keys.length);
    expect(rows()[0]?.offsetHeight).toBe(32);
    expect(list.offsetHeight).toBeGreaterThan(scroller.clientHeight);
  });
  const size = Number(rows()[0]!.getAttribute("aria-setsize"));
  sidebar.sessionsShowPreview = true;
  await waitForSolid(() => {
    expect(rows()[0]?.textContent).toContain("Reviewing source");
    expect(rows()[0]?.offsetHeight).toBe(44);
    const remaining = size - Number(rows()[rows().length - 1]!.getAttribute("aria-posinset"));
    expect(remaining).toBeGreaterThan(0);
    expect(list.style.paddingBlockEnd).toBe(`${remaining * 44}px`);
  });
  const first = rows()[0]!;
  scroller.scrollTop = scroller.scrollHeight;
  await waitForSolid(() => expect(first.isConnected).toBe(false));
  sidebar.sessionsShowPreview = false;
  await waitForSolid(() => {
    expect(rows()[0]?.offsetHeight).toBe(32);
    const preceding = Number(rows()[0]!.getAttribute("aria-posinset")) - 1;
    expect(preceding).toBeGreaterThan(0);
    expect(rows()[0]!.style.marginBlockStart).toBe(`${preceding * 32}px`);
  });
});

it("keeps enlarged child groups apart when child loading settles after reopening", async () => {
  const parentKey = "agent:main:parent";
  const nextKey = "agent:main:next";
  const childKeys = Array.from({ length: 4 }, (_, index) => `agent:main:dashboard:child-${index}`);
  const harness = createSessionsHarness("main", [parentKey, nextKey, ...childKeys]);
  const result = harness.sessions.state.result!;
  result.sessions.forEach((row, index) => {
    Object.assign(
      row,
      index === 0
        ? { label: "Parent task", childSessions: childKeys, createdAt: 100 }
        : index === 1
          ? { label: "Following task", createdAt: 90 }
          : {
              label: `Child ${index}`,
              kind: "direct",
              spawnedBy: parentKey,
              parentSessionKey: parentKey,
              createdAt: index,
            },
    );
  });
  harness.list.mockImplementation(async (options) => ({
    ...result,
    sessions:
      options?.spawnedBy === parentKey
        ? result.sessions.filter((row) => childKeys.includes(row.key))
        : result.sessions,
    hasMore: false,
  }));
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    harness.sessions,
  );
  sidebar.style.cssText = "display:block;width:320px;height:700px;--control-ui-text-scale:1.25";
  const scroller = sidebar.querySelector<HTMLElement>(".sidebar-shell__body")!;
  scroller.style.cssText = "height:600px;flex:none;overflow:auto";
  sidebar.setSessionSortMode("created");
  sidebar.connected = true;
  sidebar.sessionsShowPreview = false;
  await waitForSolid(() =>
    expect(sidebar.querySelector(`[data-child-session-toggle="${parentKey}"]`)).not.toBeNull(),
  );
  const toggle = sidebar.querySelector<HTMLButtonElement>(
    `[data-child-session-toggle="${parentKey}"]`,
  )!;
  if (toggle.getAttribute("aria-expanded") !== "true") {
    toggle.click();
  }
  const separated = () => {
    const children = [
      ...sidebar.querySelectorAll<HTMLElement>(
        `[data-session-tree="${parentKey}"] .sidebar-recent-session--child`,
      ),
    ];
    expect(children).toHaveLength(childKeys.length);
    const next = sidebar.querySelector<HTMLElement>(`[data-session-key="${nextKey}"]`)!;
    const lastChild = children.at(-1)!;
    expect(lastChild.getBoundingClientRect().height).toBeGreaterThan(32);
    expect(next.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      lastChild.getBoundingClientRect().bottom,
    );
  };
  await waitForSolid(separated);
  for (let cycle = 0; cycle < 3; cycle++) {
    toggle.click();
    await waitForSolid(() =>
      expect(
        sidebar.querySelectorAll(
          `[data-session-tree="${parentKey}"] .sidebar-recent-session--child`,
        ),
      ).toHaveLength(0),
    );
    toggle.click();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    await waitForSolid(separated);
  }
});

it("remeasures mounted rows when content above an overflowing list resizes", async () => {
  const keys = Array.from({ length: 40 }, (_, i) => `agent:main:dashboard:task-${i}`);
  const { sidebar } = await mountSidebar(
    createGateway(createTestGatewayClient(async () => ({}))),
    createSessionsHarness("main", keys).sessions,
  );
  sidebar.style.cssText = "display:block;width:320px;height:700px";
  const scroller = sidebar.querySelector<HTMLElement>(".sidebar-shell__body")!;
  scroller.style.cssText = "height:600px;flex:none;overflow:auto";
  sidebar.connected = true;
  const mounted = () => sidebar.querySelectorAll("[data-session-window-key]").length;
  const settledCount = async () => {
    let previous = -1;
    await waitForSolid(async () => {
      const count = mounted();
      const stable = count === previous;
      previous = count;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      expect(stable && count > 0 && count < keys.length).toBe(true);
    });
    return previous;
  };
  const initial = await settledCount();
  const width = scroller.clientWidth;
  const list = sidebar.querySelector<HTMLElement>(".sidebar-recent-sessions")!;
  list.style.paddingTop = "300px";
  await waitForSolid(() => expect(mounted()).toBeLessThan(initial));
  list.style.paddingTop = "";
  await waitForSolid(() => expect(mounted()).toBe(initial));
  expect(scroller.clientWidth).toBe(width);
});
