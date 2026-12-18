import "./test/dom.setup.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWorkboardCard } from "./lib/workboard/test/index-helpers.ts";
import type { WorkboardCard } from "./lib/workboard/types.ts";
import { workboardPageTarget } from "./pages/workboard/page-target.ts";
import { createWorkboardSessionCardQueries } from "./session-cards.ts";
import { workboardTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";
import { createWorkboardWatchedCardsAccessory } from "./watched-cards.tsx";

const sessionKey = "agent:main:dashboard:lead";
const base = Date.UTC(2026, 11, 18, 12);
const minutes = (count: number) => count * 60_000;

function watchedCard(overrides: Partial<WorkboardCard>): WorkboardCard {
  return createWorkboardCard({
    updatedAt: base,
    ...overrides,
    metadata: {
      ...overrides.metadata,
      automation: {
        boardId: "ops",
        wakeSessionKey: sessionKey.toUpperCase(),
        ...overrides.metadata?.automation,
      },
    },
  });
}

function setup(initial: WorkboardCard[]) {
  vi.useFakeTimers();
  vi.setSystemTime(base);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = workboardTestHost();
  fixture.connection.connected = true;
  fixture.connection.canWrite = false;
  const stored = new Map<string, string>();
  const recoveryStorage = {
    version: 1 as const,
    assertCurrent: vi.fn(),
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  Object.assign(fixture.host, { recoveryStorage });
  let cards = initial;
  const request = vi.fn(async () => ({ cards }));
  fixture.host.request = request as typeof fixture.host.request;
  const queries = createWorkboardSessionCardQueries(fixture.host);
  const view = createWorkboardWatchedCardsAccessory(queries);
  let handle: ReturnType<typeof view> | undefined;
  const container = document.body.appendChild(document.createElement("div"));
  const mount = () => {
    handle?.dispose?.();
    handle = view(container, createViewContext(fixture.host, { sessionKey }));
  };
  onTestFinished(() => {
    handle?.dispose?.();
    queries.dispose();
    container.remove();
  });
  mount();
  let revision = 1;
  return {
    ...fixture,
    stored,
    request,
    container,
    remount: async () => {
      mount();
      await vi.advanceTimersByTimeAsync(0);
    },
    present: async (presented: boolean) => {
      handle?.update?.(createViewContext(fixture.host, { sessionKey }, presented));
      await vi.advanceTimersByTimeAsync(0);
    },
    async publish(next: WorkboardCard[]) {
      cards = next;
      fixture.emit("plugin.workboard.changed", { epoch: "watch", revision: ++revision });
      await vi.advanceTimersByTimeAsync(0);
    },
    pin: () => container.querySelector<HTMLElement>('[data-test-id="workboard-watched-cards"]'),
    toggle: () => container.querySelector<HTMLButtonElement>(".workboard-watched-pin__toggle")!,
    text: (selector: string) => container.querySelector(selector)?.textContent,
    rows: () =>
      [...container.querySelectorAll(".workboard-watched-pin__row-title")].map(
        (row) => row.textContent,
      ),
  };
}

it("renders nothing when no card wakes this session", async () => {
  const view = setup([
    createWorkboardCard({ id: "linked", title: "Execution only", sessionKey }),
    watchedCard({ id: "archived", title: "Archived", metadata: { archivedAt: base } }),
    watchedCard({
      id: "elsewhere",
      title: "Other session",
      metadata: { automation: { wakeSessionKey: "agent:main:other" } },
    }),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.request).toHaveBeenCalledOnce();
  expect(view.container.childElementCount).toBe(0);
});

it("summarizes one watched card, opens it in one click, and expands to its row", async () => {
  const card = watchedCard({
    id: "review-card",
    title: "Ship the release notes",
    status: "review",
    agentId: "main",
  });
  const view = setup([card]);
  expect(view.request).toHaveBeenCalledOnce();
  expect(view.container.childElementCount).toBe(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.pin()?.dataset).toMatchObject({ tone: "attention", expanded: "false" });
  expect(view.text(".workboard-watched-pin__status")).toBe("Review");
  expect(view.text(".workboard-watched-pin__title")).toBe("Ship the release notes");
  expect(view.text(".workboard-watched-pin__meta")).toBe("main");
  expect(view.text("[role=status]")).toBe("Ship the release notes: Review");
  expect(view.toggle().getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector(".workboard-watched-pin__list")).toBeNull();
  expect(view.container.querySelector(".workboard-watched-pin__dismiss")).toBeNull();

  const open = view.container.querySelector<HTMLAnchorElement>(".workboard-watched-pin__open")!;
  expect(open.getAttribute("href")).toBe("/workboard/ops");
  Object.assign(view.host.agents, { scopeId: "writer" });
  open.click();
  expect(view.host.agents.setScope).toHaveBeenCalledWith(null);
  expect(view.host.navigation.openPage).toHaveBeenCalledWith(workboardPageTarget("ops", card.id));

  view.toggle().click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.toggle().getAttribute("aria-expanded")).toBe("true");
  const list = view.container.querySelector(".workboard-watched-pin__list")!;
  expect(view.toggle().getAttribute("aria-controls")).toBe(list.id);
  expect(view.rows()).toEqual(["Ship the release notes"]);
  expect(view.text(".workboard-watched-pin__row-meta")).toBe("Review · main");
});

it("ranks a blocked card by its stored ask kind", async () => {
  const blocked = (id: string, updatedAt: number, automation: object) =>
    watchedCard({ id, title: id, status: "blocked", updatedAt, metadata: { automation } });
  const view = setup([
    blocked("plain", base + 3, {}),
    blocked("external", base + 2, { ask: "Waiting on the vendor", askKind: "external" }),
    blocked("input", base + 1, { askKind: "input" }),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.text(".workboard-watched-pin__meta")).toBe("1 awaiting decision · 2 blocked");
  view.toggle().click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.rows()).toEqual(["input", "plain", "external"]);
});

it("orders watched cards by urgency, follows live changes, and remembers expansion", async () => {
  const running = watchedCard({ id: "running", title: "Running", status: "running" });
  const cards = [
    watchedCard({ id: "ready", title: "Ready", status: "ready", updatedAt: base + 5 }),
    watchedCard({ id: "done", title: "Done", status: "done", completedAt: base }),
    running,
    watchedCard({ id: "review", title: "Review", status: "review" }),
    watchedCard({ id: "blocked", title: "Blocked", status: "blocked" }),
    watchedCard({ id: "decision", title: "Decision", status: "blocked", labels: ["Decision"] }),
    watchedCard({
      id: "ask",
      title: "Ask only",
      status: "blocked",
      updatedAt: base - 1,
      metadata: { automation: { ask: "Which tenant?" } },
    }),
  ];
  const view = setup(cards);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.text(".workboard-watched-pin__title")).toBe("Watching 7 cards");
  expect(view.text(".workboard-watched-pin__meta")).toBe(
    "2 awaiting decision · 1 blocked · 1 in review",
  );
  expect(view.container.querySelector(".workboard-watched-pin__open")).toBeNull();
  expect(
    view.container.querySelector(".workboard-watched-pin__dismiss")?.getAttribute("aria-label"),
  ).toBe("Dismiss Done");

  view.toggle().click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.rows()).toEqual([
    "Decision",
    "Ask only",
    "Blocked",
    "Review",
    "Running",
    "Ready",
    "Done",
  ]);
  expect(JSON.parse(view.stored.get("watched-cards:expanded:v1")!)).toEqual({
    [sessionKey]: true,
  });

  await view.publish(
    cards.with(cards.indexOf(running), {
      ...running,
      title: "Running renamed",
      status: "review",
      updatedAt: base + 9,
    }),
  );
  expect(view.rows()).toEqual([
    "Decision",
    "Ask only",
    "Blocked",
    "Running renamed",
    "Review",
    "Ready",
    "Done",
  ]);
  expect(view.text(".workboard-watched-pin__meta")).toBe(
    "2 awaiting decision · 1 blocked · 2 in review",
  );

  await view.remount();
  expect(view.toggle().getAttribute("aria-expanded")).toBe("true");
  view.toggle().click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.container.querySelector(".workboard-watched-pin__list")).toBeNull();
  expect(JSON.parse(view.stored.get("watched-cards:expanded:v1")!)).toEqual({
    [sessionKey]: false,
  });
});

it("retires completed cards after fifteen minutes or when dismissed by completion", async () => {
  const done = watchedCard({
    id: "done",
    title: "Finished earlier",
    status: "done",
    completedAt: base - minutes(10),
    updatedAt: base - minutes(10),
  });
  const view = setup([done]);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.pin()?.dataset.tone).toBe("done");
  await vi.advanceTimersByTimeAsync(minutes(5) - 1);
  expect(view.text(".workboard-watched-pin__title")).toBe("Finished earlier");
  await vi.advanceTimersByTimeAsync(1);
  expect(view.container.childElementCount).toBe(0);

  const running = watchedCard({ id: "skewed", title: "Skewed clock", status: "running" });
  await view.publish([done, running]);
  const stamp = base - minutes(30);
  await view.publish([done, { ...running, status: "done", completedAt: stamp }]);
  expect(view.text(".workboard-watched-pin__title")).toBe("Skewed clock");

  const completed = { ...running, status: "done" as const, completedAt: stamp };
  view.container.querySelector<HTMLButtonElement>(".workboard-watched-pin__dismiss")!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.container.childElementCount).toBe(0);
  expect(JSON.parse(view.stored.get("watched-cards:dismissed:v1")!)).toEqual({
    [`${sessionKey}\nskewed`]: stamp,
  });

  await view.publish([done, { ...completed, updatedAt: Date.now() }]);
  expect(view.container.childElementCount).toBe(0);
  await view.publish([done, { ...running, status: "review", updatedAt: Date.now() }]);
  expect(view.text(".workboard-watched-pin__status")).toBe("Review");
  await view.publish([done, { ...completed, completedAt: Date.now(), updatedAt: Date.now() }]);
  expect(view.text(".workboard-watched-pin__status")).toBe("Done");

  const blocked = watchedCard({ id: "blocked", title: "Still blocked", status: "blocked" });
  const another = { ...completed, id: "another", title: "Also done", completedAt: Date.now() };
  await view.publish([
    blocked,
    { ...completed, completedAt: Date.now(), updatedAt: Date.now() },
    another,
  ]);
  view.toggle().click();
  await vi.advanceTimersByTimeAsync(0);
  const clear = view.container.querySelector<HTMLButtonElement>(".workboard-watched-pin__dismiss")!;
  expect(clear.textContent).toBe("Clear completed");
  expect(clear.getAttribute("aria-label")).toBeNull();
  clear.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.rows()).toEqual(["Still blocked"]);
  expect(document.activeElement).toBe(view.toggle());
  expect(view.container.querySelector(".workboard-watched-pin__dismiss")).toBeNull();

  await view.publish([
    blocked,
    { ...another, id: "row-done", title: "Row done", completedAt: Date.now() },
  ]);
  const rowDismiss = view.container.querySelector<HTMLButtonElement>(
    ".workboard-watched-pin__row-dismiss",
  )!;
  expect(rowDismiss.getAttribute("aria-label")).toBe("Dismiss Row done");
  rowDismiss.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(view.rows()).toEqual(["Still blocked"]);
  expect(document.activeElement).toBe(view.toggle());

  const away = watchedCard({ id: "away", title: "Finished while away", status: "running" });
  await view.publish([blocked, away]);
  expect(view.rows()).toEqual(["Still blocked", "Finished while away"]);
  await view.present(false);
  await view.publish([blocked, { ...away, status: "done", completedAt: Date.now() - minutes(30) }]);
  await view.present(true);
  expect(view.rows()).toEqual(["Still blocked"]);
});
