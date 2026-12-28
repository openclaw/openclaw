import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  ControlUiAgentPickerProps,
  ControlUiComponents,
} from "openclaw/plugin-sdk/control-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGatewaySession,
  createWorkboardCard,
} from "../../lib/workboard/test/index-helpers.ts";
import { afterWorkboardUpdate } from "../../test/settle.ts";
import { openCardMenu, requireButton } from "./view.test-support.ts";
import {
  mountPage,
  observeSessions,
  openBoardEditor,
  openSessionTab,
  openSessionButton,
  sessionPicker,
} from "./workboard-page.test-support.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("loads, refreshes, and searches cards through the plugin's authenticated host", async () => {
  const page = mountPage({ connected: true });
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Initial card"));
  page.focus();
  expect(document.activeElement).toBe(page.container.querySelector(".workboard-search-trigger"));
  page.cards([createWorkboardCard({ title: "Updated card" })]);
  page.fixture.emit("plugin.workboard.changed", { epoch: "current", revision: 1 });
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Updated card"));
  expect(page.container.textContent).not.toContain("Initial card");
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(".workboard-search-trigger"),
    "search trigger",
  ).click();
  const input = await afterWorkboardUpdate(() => {
    const current = expectDefined(
      page.container.querySelector<HTMLInputElement>("#workboard-search-input"),
      "search input",
    );
    expect(document.activeElement).toBe(current);
    return current;
  });
  page.focus();
  expect(document.activeElement).toBe(input);
  input.value = "Updated";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await afterWorkboardUpdate(() => {
    expect(page.workboard.state.query).toBe("Updated");
    expect(page.container.querySelector(".workboard-filter-chip")?.textContent).toContain(
      "Updated",
    );
  });
  expect(page.container.querySelector("#workboard-search-input")).toBe(input);
  expect(document.activeElement).toBe(input);
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  await afterWorkboardUpdate(() =>
    expect(document.activeElement).toBe(
      expectDefined(
        page.container.querySelector<HTMLButtonElement>(".workboard-search-trigger"),
        "restored search trigger",
      ),
    ),
  );
  expect(page.workboard.state.query).toBe("");
});

it("indexes the existing session window once and never fetches titles for board cards", async () => {
  const page = mountPage();
  const rows = Array.from({ length: 32 }, (_, index) =>
    createGatewaySession({ key: "agent:main:roster-" + index }),
  );
  const cards = Array.from({ length: 12 }, (_, index) =>
    createWorkboardCard({ id: "card-" + index, sessionKey: "agent:main:card-" + index }),
  );
  const inspectedRows = () =>
    vi
      .mocked(page.fixture.host.sessions.normalizeKey)
      .mock.calls.filter(([key]) => key.startsWith("agent:main:roster-"));
  Object.assign(page.fixture.host.sessions, {
    rows: [...rows, ...cards.map((card) => createGatewaySession({ key: card.sessionKey! }))],
  });
  page.cards(cards);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(12),
  );
  expect(inspectedRows()).toHaveLength(32);

  const [first, ...remaining] = cards;
  page.cards([{ ...expectDefined(first, "first card"), title: "Refreshed card" }, ...remaining]);
  page.fixture.emit("plugin.workboard.changed", { epoch: "current", revision: 1 });
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Refreshed card"));
  expect(inspectedRows()).toHaveLength(32);
  expect(page.fixture.host.sessions.observe).not.toHaveBeenCalled();
  expect(page.fixture.host.sessions.refresh).not.toHaveBeenCalled();
});

it("shares one scoped window across linked tiles and the Sessions picker, then releases it when hidden", async () => {
  const page = mountPage();
  const rows = ["Build preview", "Review logs"].map((displayName, i) =>
    createGatewaySession({ key: `agent:writer:work-${i}`, displayName }),
  );
  const observe = observeSessions(page, { sessions: rows, hasMore: false });
  page.cards(
    rows.map(({ key }) => createWorkboardCard({ id: key, agentId: "writer", sessionKey: key })),
  );
  page.fixture.host.agents.setScope("main");
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() => expect(page.workboard.state.loaded).toBe(true));
  expect(observe).not.toHaveBeenCalled();

  const expectTileNames = () => {
    const names = Array.from(
      page.container.querySelectorAll(".workboard-card"),
      (tile) => tile.querySelector(".workboard-card__session-name")?.textContent,
    );
    expect(names).toHaveLength(2);
    expect(new Set(names)).toEqual(new Set(["Build preview", "Review logs"]));
  };
  Object.assign(page.fixture.host.sessions, {
    rows: [createGatewaySession({ key: "agent:writer:unrelated" })],
  });
  page.fixture.host.agents.setScope("writer");
  await afterWorkboardUpdate(() => {
    const tiles = [...page.container.querySelectorAll(".workboard-card")];
    expectTileNames();
    for (const tile of tiles) {
      expect(
        tile.querySelector(".workboard-card__session-marker")?.getAttribute("aria-label"),
      ).toBe("Running");
    }
  });
  expect(observe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ agentId: "writer", includeDerivedTitles: true, limit: 100 }),
    expect.any(Function),
  );
  Object.assign(page.fixture.host.sessions, {
    rows: [createGatewaySession({ key: "agent:writer:other" })],
  });
  page.fixture.notify();
  await vi.advanceTimersByTimeAsync(0);
  expectTileNames();
  expect(observe.mock.results[0]?.value.dispose).not.toHaveBeenCalled();
  const publish = expectDefined(observe.mock.calls[0]?.[1], "tile listener");
  publish({ result: null, loading: true, error: null });
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelector(".workboard-card__session-name")?.textContent).toBe(
      "Linked session",
    ),
  );
  publish({
    result: {
      sessions: rows.map(({ key, displayName }) =>
        createGatewaySession({ key, displayName, status: "failed", hasActiveRun: false }),
      ),
    },
    loading: false,
    error: null,
  });
  await afterWorkboardUpdate(() => {
    const badges = page.container.querySelectorAll(
      ".workboard-session-status__trigger .workboard-session-badge",
    );
    expect(Array.from(badges, (badge) => badge.textContent)).toEqual(["Failed", "Failed"]);
  });
  const subscription = expectDefined(observe.mock.results[0]?.value, "tile window");
  requireButton(page.container, "New board").click();
  await afterWorkboardUpdate(() =>
    expectDefined(
      page.container.querySelector<HTMLInputElement>('input[name="board-kind"][value="sessions"]'),
      "Sessions board",
    ).click(),
  );
  await afterWorkboardUpdate(() => expect(observe).toHaveBeenCalledOnce());
  requireButton(page.container, "Cancel").click();
  await afterWorkboardUpdate(() => expect(subscription.dispose).not.toHaveBeenCalled());
  const releaseDetail = vi.fn();
  observe.mockImplementationOnce((_query, listener) => {
    listener({ result: null, loading: true, error: null });
    return { refresh: vi.fn(async () => undefined), dispose: releaseDetail };
  });
  expectDefined(page.container.querySelector<HTMLElement>(".workboard-card"), "tile").click();
  await afterWorkboardUpdate(() => {
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.lastCall?.[0]).toMatchObject({ search: page.workboard.state.detailCardId });
    expect(subscription.dispose).not.toHaveBeenCalled();
    expectTileNames();
    const detail = expectDefined(page.container.querySelector(".workboard-detail"), "details");
    requireButton(detail, "Close").click();
  });
  await afterWorkboardUpdate(() => {
    expect(releaseDetail).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledTimes(2);
    expect(subscription.dispose).not.toHaveBeenCalled();
  });
  page.present(false);
  await afterWorkboardUpdate(() => expect(subscription.dispose).toHaveBeenCalledOnce());
  expect(page.fixture.host.sessions.refresh).not.toHaveBeenCalled();
});

it.each(["New card", "Edit card"] as const)(
  "opens a shared session window for %s without linked tiles and retires its offline choices",
  async (action) => {
    const page = mountPage({ connected: true });
    const row = createGatewaySession({ key: "agent:main:directory", displayName: "Release plan" });
    const refresh = vi.fn(async () => undefined);
    const observe = vi
      .mocked(page.fixture.host.sessions.observe)
      .mockImplementation((_query, publish) => {
        publish({ result: null, loading: false, error: "Session list unavailable" });
        refresh.mockImplementation(async () => {
          publish({ result: { sessions: [row] }, loading: false, error: null });
        });
        return { refresh, dispose: vi.fn() };
      });
    const ambient = createGatewaySession({ key: "agent:main:ambient", displayName: "Inbox" });
    Object.assign(page.fixture.host.sessions, { rows: [ambient] });
    await afterWorkboardUpdate(() => expect(page.workboard.state.loaded).toBe(true));
    expect(observe).not.toHaveBeenCalled();
    const card = expectDefined(page.container.querySelector(".workboard-card"), "unlinked card");
    const target = action === "New card" ? page.container : openCardMenu(card);
    requireButton(target, action).click();
    const form = await afterWorkboardUpdate(() =>
      expectDefined(page.container.querySelector(".workboard-draft"), "card draft"),
    );
    const title = expectDefined(
      form.querySelector<HTMLInputElement>(".workboard-draft__title"),
      "title",
    );
    title.value = "Review queue";
    title.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const field = expectDefined(
      sessionPicker(page.container).closest(".workboard-field"),
      "session field",
    );
    expect(field.querySelector('[role="alert"]')?.textContent).toBe("Session list unavailable");
    requireButton(field, "Retry").click();
    const labels = () => sessionPicker(page.container).options.map(({ label }) => label);
    await afterWorkboardUpdate(() => {
      const options = labels();
      expect(options).toContain("Inbox");
      expect(options).toContain("Release plan");
      expect(refresh).toHaveBeenCalledOnce();
      expect(field.querySelector('[role="alert"]')).toBeNull();
      expect(page.container.querySelector(".workboard-draft__title")).toBe(title);
      expect(title.value).toBe("Review queue");
      expect(observe).toHaveBeenCalledOnce();
    });
    const subscription = expectDefined(observe.mock.results[0]?.value, "draft window");
    Object.assign(page.fixture.host.sessions, { rows: [] });
    page.fixture.connection.connected = false;
    page.fixture.notify();
    await afterWorkboardUpdate(() => {
      expect(labels()).toContain("Release plan");
      expect(subscription.dispose).not.toHaveBeenCalled();
    });
    if (action === "New card") {
      page.fixture.host.agents.setScope("writer");
    } else {
      page.fixture.connection.canRead = false;
      page.fixture.notify();
    }
    await afterWorkboardUpdate(() => {
      expect(subscription.dispose).toHaveBeenCalledOnce();
      expect(observe).toHaveBeenCalledOnce();
      if (action === "New card") {
        expect(labels()).not.toContain("Release plan");
      } else {
        expect(page.container.querySelector(".workboard-draft")).toBeNull();
      }
    });
  },
);

it("keeps scope writer recoverable after the roster shrinks to one agent", async () => {
  const scope = "writer";
  const page = mountPage();
  page.cards([
    createWorkboardCard({ id: "main-card", title: "Main agent task", agentId: "main" }),
    createWorkboardCard({ id: "writer-card", title: "Writer agent task", agentId: "writer" }),
  ]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(2),
  );
  page.fixture.host.agents.setScope(scope);
  page.agents([{ id: "main" }]);
  await page.fixture.host.agents.refresh();
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(1),
  );
  expect(page.container.textContent).toContain("Writer agent task");
  const picker = expectDefined(
    page.container.querySelector<HTMLElement & ControlUiAgentPickerProps>(
      ".workboard-agent-filter [data-test-agent-picker]",
    ),
    "desktop scope picker",
  );
  expect(picker.value).toBe(scope);
  expect(picker.options).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: scope, label: scope }),
      expect.objectContaining({ value: "", label: "All agents" }),
    ]),
  );
  picker.onSelect("");
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(2),
  );
  expect(page.container.textContent).toContain("Main agent task");
  expect(page.container.textContent).toContain("Writer agent task");
  expect(page.fixture.host.agents.scopeId).toBeNull();
  expect(page.container.querySelector(".workboard-scope")).toBeNull();
});

it("clears filters without changing the global agent context", async () => {
  const page = mountPage();
  page.agents([
    { id: "main", name: "Molty" },
    { id: "molty-2", name: "Molty" },
    { id: "writer", name: "Writer" },
    { id: "openclaw", kind: "system" },
    { id: "editor", name: "openclaw" },
    { id: "all", name: "Riley" },
    { id: "default", name: "Riley" },
    { id: "long-a", name: "W".repeat(60) },
    { id: "long-b", name: "W".repeat(60) },
  ]);
  page.cards([
    createWorkboardCard({
      id: "main-high",
      title: "Molty high task",
      agentId: "main",
      priority: "high",
    }),
    createWorkboardCard({
      id: "writer-urgent",
      title: "Writer urgent task",
      agentId: "writer",
      priority: "urgent",
    }),
    createWorkboardCard({
      id: "writer-low",
      title: "Writer low task",
      agentId: "writer",
      priority: "low",
    }),
  ]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(3),
  );
  for (const priority of ["High", "Urgent"]) {
    const selector = `.workboard-filter-section__options[aria-label="Priority"] label[title="${priority}"] input`;
    expectDefined(page.container.querySelector<HTMLInputElement>(selector), priority).click();
    await afterWorkboardUpdate(() =>
      expect(page.workboard.state.priorityFilter.size).toBe(priority === "High" ? 1 : 2),
    );
  }
  const picker = expectDefined(
    page.container.querySelector<HTMLElement & ControlUiAgentPickerProps>(
      ".workboard-agent-filter [data-test-agent-picker]",
    ),
    "global agent filter",
  );
  const optionValue = (label: string) => picker.options.find((o) => o.label === label)!.value;
  const chipSelector = 'button[aria-label="Remove filter: Agent: Molty (main)"]';
  const removeAgentChip = () => page.container.querySelector<HTMLButtonElement>(chipSelector);
  expect(picker.options.map(({ value, label }) => `${value}=${label}`).join(",")).toBe(
    `=All agents,main=Molty (main),molty-2=Molty (molty-2),writer=Writer,editor=openclaw,all=Riley (all),default=Riley (default),long-a=${"W".repeat(60)} (long-a),long-b=${"W".repeat(60)} (long-b)`,
  );
  picker.onSelect(optionValue("Molty (main)"));
  await afterWorkboardUpdate(() => {
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(1);
    expect(page.container.querySelector('button[aria-label="Filters, 1 active"]')).not.toBeNull();
    expect(removeAgentChip()).not.toBeNull();
  });
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(".workboard-filter-clear"),
    "clear filters",
  ).click();
  expect(page.fixture.host.agents.setScope).toHaveBeenLastCalledWith("main");
  await afterWorkboardUpdate(() => {
    const board = page.container.querySelector(".workboard-board")?.textContent;
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(1);
    expect(board).toContain("Molty high task");
    expect(board).not.toContain("Writer urgent task");
    expect(board).not.toContain("Writer low task");
    expect(page.container.querySelector('button[aria-label="Filters, 1 active"]')).toBeNull();
    expect(removeAgentChip()).not.toBeNull();
  });
  expect(page.workboard.state.priorityFilter.size).toBe(0);
  expectDefined(removeAgentChip(), "remove mobile agent scope").click();
  expect(page.fixture.host.agents.setScope).toHaveBeenLastCalledWith(null);
  await afterWorkboardUpdate(() => {
    expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(3);
    expect(page.container.querySelector(".workboard-filter-chip--mobile")).toBeNull();
  });
  for (const label of [
    "openclaw",
    "Riley (all)",
    "Riley (default)",
    `${"W".repeat(60)} (long-a)`,
  ]) {
    picker.onSelect(optionValue(label));
    await afterWorkboardUpdate(() => {
      const chip = page.container.querySelector(".workboard-filter-chip--mobile");
      expect([
        chip?.querySelector(".workboard-filter-chip__label")?.textContent,
        chip?.querySelector(".workboard-filter-chip__remove")?.getAttribute("aria-label"),
      ]).toEqual([`Agent: ${label}`, `Remove filter: Agent: ${label}`]);
      expect(page.container.querySelectorAll(".workboard-card")).toHaveLength(0);
    });
  }
});

it("suspends the session summary when its page is hidden and resumes on return", async () => {
  const page = mountPage();
  const session = createGatewaySession({
    key: "agent:main:retained",
    agentId: "main",
    displayName: undefined,
  });
  observeSessions(page, { sessions: [session], hasMore: false });
  Object.assign(page.fixture.host.sessions, { rows: [session] });
  const card = createWorkboardCard({ sessionKey: session.key });
  page.cards([card]);
  page.workboard.state.detailCardId = card.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await openSessionTab(page);
  const summaries = () => [
    ...page.container.querySelectorAll<HTMLElement & { presented: boolean }>(
      "[data-test-session-summary]",
    ),
  ];
  await afterWorkboardUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(true),
  );
  expect(page.container.querySelector(".workboard-card__session-name")?.textContent).toBe(
    "Untitled session",
  );
  expect(page.container.querySelector(".workboard-detail__session-name")?.textContent).toBe(
    "Untitled session",
  );
  page.present(false);
  await afterWorkboardUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(false),
  );
  page.fixture.emit("session.message", { sessionKey: session.key, agentId: "main" });
  await Promise.resolve();
  expect(summaries().some((summary) => summary.presented)).toBe(false);
  page.present(true);
  await afterWorkboardUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(true),
  );
});

it("uses a completed exact lookup on the focused tile outside the shared window", async () => {
  const page = mountPage();
  const session = createGatewaySession({ key: "agent:main:late", displayName: "Outside window" });
  const card = createWorkboardCard({ sessionKey: session.key });
  const observe = vi
    .mocked(page.fixture.host.sessions.observe)
    .mockImplementation((query, listener) => {
      listener({
        result: { sessions: query.search ? [session] : [], hasMore: !query.search },
        loading: false,
        error: null,
      });
      return { refresh: vi.fn(async () => undefined), dispose: vi.fn() };
    });
  page.cards([card]);
  page.workboard.state.detailCardId = card.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await openSessionTab(page);
  await afterWorkboardUpdate(() =>
    expect(page.container.querySelector(".workboard-detail__session-name")?.textContent).toBe(
      "Outside window",
    ),
  );
  expect(page.container.querySelector(".workboard-card__session-name")?.textContent).toBe(
    "Outside window",
  );
  expect(
    page.container.querySelector(".workboard-card__session-marker")?.getAttribute("aria-label"),
  ).toBe("Running");
  expect(observe.mock.calls.filter(([query]) => query.search)).toHaveLength(1);
});

it("resolves an open subagent:workboard-default-writer card independently of the filtered session roster", async () => {
  const link = "subagent:workboard-default-writer";
  const key = "agent:writer:subagent:workboard-default-writer";
  const page = mountPage();
  const session = createGatewaySession({ key, agentId: "writer" });
  const primaryRows = [createGatewaySession({ key: "global", agentId: "main", kind: "global" })];
  const observe = observeSessions(page, { sessions: [session], hasMore: false });
  Object.assign(page.fixture.host.sessions, { rows: primaryRows });
  const card = createWorkboardCard({ agentId: "main", sessionKey: link });
  page.cards([card]);
  page.workboard.state.detailCardId = card.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await openSessionTab(page);
  await afterWorkboardUpdate(() =>
    expect(page.fixture.host.components.mountSessionSummary).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ session: { sessionKey: key, agentId: "writer" } }),
    ),
  );
  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({
      search: link,
      archived: "all",
      limit: 2,
      includeGlobal: false,
      includeUnknown: false,
      includeDerivedTitles: true,
    }),
    expect.any(Function),
  );
  expect(page.fixture.host.sessions.rows).toEqual(primaryRows);
  expect(page.fixture.host.sessions.refresh).not.toHaveBeenCalled();
  expectDefined(openSessionButton(page.container), "open resolved session").click();
  expect(page.fixture.host.sessions.open).toHaveBeenCalledWith({
    sessionKey: key,
    agentId: "writer",
  });
});

it("keeps a bare unknown link unresolved despite an ambient roster owner", async () => {
  const key = "unknown";
  const page = mountPage();
  const ambient = createGatewaySession({ key, kind: key, agentId: "main" });
  const exact = createGatewaySession({ key: "agent:writer:existing", agentId: "writer" });
  Object.assign(page.fixture.host.sessions, { rows: [ambient, exact] });
  const observe = observeSessions(page, { sessions: [ambient], hasMore: false });
  const card = createWorkboardCard({ agentId: "writer", sessionKey: key });
  page.cards([card]);
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await afterWorkboardUpdate(() =>
    expect(page.container.querySelector(".workboard-card")?.textContent).toContain("Unknown"),
  );
  expect(page.container.querySelector(".workboard-card__session-name")?.textContent).toBe(
    "Linked session",
  );
  const menu = openCardMenu(page.container.querySelector(".workboard-card")!);
  expect(openSessionButton(page.container)).toBeUndefined();
  expect(page.container.querySelector('button[aria-label="Stop session"]')).toBeNull();
  expectDefined(
    menu.querySelector<HTMLButtonElement>('button[aria-label="View details"]'),
    "open unresolved card details",
  ).click();
  await afterWorkboardUpdate(() =>
    expect(
      page.container
        .querySelector(".workboard-detail .workboard-session-badge")
        ?.textContent?.trim(),
    ).toBe("Ambiguous"),
  );
  expect(
    page.container.querySelector(".workboard-detail__session-row")?.getAttribute("title"),
  ).toBe("Edit the card to select an exact session");
  expect(page.container.querySelector(".workboard-detail__session-name")?.textContent).toBe(
    "Linked session",
  );
  expect(observe).not.toHaveBeenCalled();
  expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalled();
  expect(openSessionButton(page.container)).toBeUndefined();
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(
      '.workboard-detail button[aria-label="Edit card"]',
    ),
    "recover the unresolved link",
  ).click();
  await afterWorkboardUpdate(() => expect(sessionPicker(page.container)).toBeDefined());
  const select = expectDefined(sessionPicker(page.container), "session link editor");
  expect(select.value).toBe(key);
  expect(select.options.map((option) => option.value)).toContain(exact.key);
});

it.each([
  {
    name: "deletion-filtered",
    owners: ["writer"],
    hasMore: false,
    totalCount: 2,
    label: "Unknown",
  },
  {
    name: "ambiguous",
    owners: ["writer", "other"],
    hasMore: false,
    totalCount: 2,
    label: "Ambiguous",
  },
  { name: "empty", owners: [], hasMore: false, totalCount: 0, label: "Unavailable" },
])(
  "keeps an $name linked-session query unresolved",
  async ({ owners, hasMore, totalCount, label }) => {
    const page = mountPage();
    const localKey = "subagent:workboard-default-unresolved";
    const observe = observeSessions(page, {
      sessions: owners.map((owner) => createGatewaySession({ key: `agent:${owner}:${localKey}` })),
      hasMore,
      totalCount,
    });
    Object.assign(page.fixture.host.sessions, {
      rows: [createGatewaySession({ key: localKey, displayName: "Held session" })],
    });
    const card = createWorkboardCard({ sessionKey: localKey });
    page.cards([card]);
    page.workboard.state.detailCardId = card.id;
    page.fixture.connection.connected = true;
    page.fixture.notify();

    await afterWorkboardUpdate(() => {
      expect(observe).toHaveBeenCalledOnce();
      expect(
        page.container
          .querySelector(".workboard-detail .workboard-session-badge")
          ?.textContent?.trim(),
      ).toBe(label);
    });
    expect(page.container.querySelector(".workboard-card__session-name")?.textContent).toBe(
      label === "Unknown" ? "Held session" : "Linked session",
    );
    const marker = page.container.querySelector(".workboard-card__session-marker");
    if (label === "Unknown") {
      expect(marker?.getAttribute("aria-label")).toBe("Running");
    } else {
      expect(marker).toBeNull();
      expect(
        page.container
          .querySelector(".workboard-card .workboard-session-badge")
          ?.textContent?.trim(),
      ).toBe(label);
    }
    expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalled();

    page.container.querySelector<HTMLButtonElement>('button[aria-label="Edit card"]')!.click();
    await afterWorkboardUpdate(() => expect(sessionPicker(page.container)).toBeDefined());
    const select = expectDefined(sessionPicker(page.container), "session picker");
    expect(select.value).toBe(localKey);
    for (const owner of owners) {
      expect(select.options.map((option) => option.value)).toContain(`agent:${owner}:${localKey}`);
    }
  },
);

it("releases the prior session query when another card takes the drawer", async () => {
  const page = mountPage();
  const firstKey = "subagent:workboard-default-first";
  const secondKey = "subagent:workboard-default-second";
  const first = createWorkboardCard({ id: "first", sessionKey: firstKey });
  const second = createWorkboardCard({ id: "second", sessionKey: secondKey });
  const releaseFirst = vi.fn();
  const observe = observeSessions(page, {
    sessions: [createGatewaySession({ key: `agent:writer:${secondKey}` })],
    hasMore: false,
  }).mockImplementationOnce((_query, listener) => {
    listener({ result: null, loading: true, error: null });
    return { refresh: vi.fn(async () => undefined), dispose: releaseFirst };
  });
  page.cards([first, second]);
  page.workboard.state.detailCardId = first.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() =>
    expect(observe.mock.calls.map(([query]) => query.search)).toEqual([firstKey, undefined]),
  );

  page.workboard.state.detailCardId = second.id;
  page.workboard.notify();
  await openSessionTab(page);
  await afterWorkboardUpdate(() =>
    expect(page.fixture.host.components.mountSessionSummary).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ session: { sessionKey: `agent:writer:${secondKey}` } }),
    ),
  );
  expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalledWith(
    expect.any(HTMLElement),
    expect.objectContaining({ session: { sessionKey: `agent:main:${firstKey}` } }),
  );
  expect(observe.mock.calls.map(([query]) => query.search)).toEqual([
    firstKey,
    undefined,
    secondKey,
  ]);
  expect(releaseFirst).toHaveBeenCalledOnce();
});

it("keeps failed metadata visible through card refreshes and recovers it with page Refresh", async () => {
  const page = mountPage();
  page.agents([{ id: "main", name: "Configured operator" }]);
  page.cards([createWorkboardCard({ title: "Initial card", agentId: "main" })]);
  const metadata = createDeferred<unknown>();
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  let metadataAvailable = false;
  page.request.mockImplementation((method) =>
    method === "agents.list" && !metadataAvailable ? metadata.promise : request(method),
  );
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Initial card"));
  metadata.reject(new Error("Agent metadata temporarily unavailable"));
  await afterWorkboardUpdate(() =>
    expect(page.activeNotices().map(({ message }) => message)).toEqual([
      "Agent metadata temporarily unavailable",
    ]),
  );

  page.cards([createWorkboardCard({ title: "Updated card", agentId: "main" })]);
  page.fixture.emit("plugin.workboard.changed", { epoch: "current", revision: 1 });
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Updated card"));
  expect(page.activeNotices().map(({ message }) => message)).toEqual([
    "Agent metadata temporarily unavailable",
  ]);
  expect(page.fixture.host.ui.showToast).toHaveBeenCalledTimes(1);
  expect(
    page.container.querySelector('.workboard-card [role="img"][aria-label="Configured operator"]'),
  ).toBeNull();
  expect(page.request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(1);

  metadataAvailable = true;
  page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
  await afterWorkboardUpdate(() =>
    expect(
      page.container.querySelector(
        '.workboard-card [role="img"][aria-label="Configured operator"]',
      ),
    ).not.toBeNull(),
  );
  expect(page.activeNotices()).toEqual([]);
  expect(page.container.textContent).toContain("Updated card");
  expect(page.request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(2);
});

it("shows independent metadata and linked-session failures together", async () => {
  const page = mountPage();
  const card = createWorkboardCard({ sessionKey: "agent:main:unavailable-session" });
  page.cards([card]);
  page.workboard.state.detailCardId = card.id;
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation((method, params) =>
    method === "agents.list"
      ? Promise.reject(new Error("Agent metadata temporarily unavailable"))
      : request(method, params),
  );
  vi.mocked(page.fixture.host.sessions.observe).mockImplementation((_query, listener) => {
    listener({ result: null, loading: false, error: "Linked session temporarily unavailable" });
    return { refresh: vi.fn(async () => undefined), dispose: vi.fn() };
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await afterWorkboardUpdate(() => {
    const message = page
      .activeNotices()
      .find(({ placement }) => placement === "background")?.message;
    expect(message).toContain("Agent metadata temporarily unavailable");
    expect(message).toContain("Linked session temporarily unavailable");
  });
});

it.each(["cards", "sessions"] as const)(
  "reports each %s board save failure once without losing the draft",
  async (kind) => {
    const page = mountPage({ boardId: "planning" });
    const failedSave = createDeferred<unknown>();
    const retriedSave = createDeferred<unknown>();
    const successfulSave = createDeferred<unknown>();
    let saves = 0;
    const request = expectDefined(page.request.getMockImplementation(), "request implementation");
    page.request.mockImplementation(async (method, params) => {
      if (method === "agents.list") {
        throw new Error("Agent metadata temporarily unavailable");
      }
      if (method === "workboard.cards.list") {
        return {
          cards: [],
          boards: [
            {
              id: "planning",
              kind,
              total: 0,
              active: 0,
              archived: 0,
              byStatus: {},
              ...(kind === "sessions"
                ? {
                    sessions: {
                      columns: [
                        { id: "working", label: "Working", description: "Active work" },
                        {
                          id: "done",
                          label: "Done",
                          description: "Completed work",
                          fallback: true,
                        },
                      ],
                    },
                  }
                : {}),
            },
          ],
        };
      }
      if (method === "workboard.boards.upsert") {
        return [failedSave, retriedSave, successfulSave][saves++]!.promise;
      }
      return request(method, params);
    });
    page.fixture.connection.connected = true;
    page.fixture.notify();
    const form = await openBoardEditor(page);
    const actionErrors = () =>
      page
        .activeNotices()
        .filter(({ placement }) => placement === "action")
        .map(({ message }) => message);
    expect(actionErrors()).toEqual([]);
    const name = expectDefined(
      form.querySelector<HTMLInputElement>(".workboard-board-draft__name input"),
      "board name",
    );
    name.value = "Release planning";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(saves).toBe(1);
    await afterWorkboardUpdate(() => {
      expect(name.disabled).toBe(true);
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    });
    failedSave.reject(new Error("Board update denied"));
    await afterWorkboardUpdate(() => {
      expect(actionErrors()).toEqual(["Board update denied"]);
    });
    expect(name.value).toBe("Release planning");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await afterWorkboardUpdate(() => {
      expect(saves).toBe(2);
      expect(name.disabled).toBe(true);
      expect(actionErrors()).toEqual([]);
    });
    expect(name.value).toBe("Release planning");
    retriedSave.reject(new Error("Board update denied"));
    await afterWorkboardUpdate(() => {
      expect(actionErrors()).toEqual(["Board update denied"]);
    });
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    successfulSave.resolve({ board: { id: "planning", name: "Release planning" } });
    await afterWorkboardUpdate(() =>
      expect(page.container.querySelector(".workboard-board-draft")).toBeNull(),
    );
  },
);

it.each(["canWrite", "connected"] as const)(
  "preserves a board draft without saving when %s is revoked",
  async (capability) => {
    const page = mountPage({ boardId: "planning" });
    const request = expectDefined(page.request.getMockImplementation(), "request implementation");
    page.request.mockImplementation(async (method, params) =>
      method === "workboard.cards.list"
        ? {
            cards: [],
            boards: [
              { id: "planning", name: "Planning", total: 0, active: 0, archived: 0, byStatus: {} },
            ],
          }
        : request(method, params),
    );
    page.fixture.connection.connected = true;
    page.fixture.notify();
    const form = await openBoardEditor(page);
    const name = expectDefined(form.querySelector<HTMLInputElement>("input"), "board name");
    name.value = "Release planning";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    page.fixture.connection[capability] = false;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(
      page.request.mock.calls.filter(([method]) => method === "workboard.boards.upsert"),
    ).toHaveLength(0);
    page.fixture.notify();
    await afterWorkboardUpdate(() =>
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true),
    );
    expect(name.value).toBe("Release planning");
    page.fixture.connection[capability] = true;
    page.fixture.notify();
    await afterWorkboardUpdate(() =>
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false),
    );
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await afterWorkboardUpdate(() => {
      expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
        id: "planning",
        name: "Release planning",
      });
      expect(page.container.querySelector(".workboard-board-draft")).toBeNull();
    });
  },
);

it("requires a canonical refresh after reconnect before mutations resume", async () => {
  const page = mountPage({ connected: true });
  await afterWorkboardUpdate(() => expect(page.workboard.state.loaded).toBe(true));
  page.fixture.connection.connected = false;
  page.fixture.notify();
  expect(page.workboard.state.mutationReadiness).toBe("canonical_reload_required");
  page.cards([createWorkboardCard({ title: "Reconnected card" })]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterWorkboardUpdate(() =>
    expect(page.container.textContent).toContain("Reconnected card"),
  );
  expect(page.workboard.state.mutationReadiness).toBe("ready");
});

it("keeps refreshed cards visible when only diagnostics fails", async () => {
  const page = mountPage({ connected: true });
  await afterWorkboardUpdate(() => expect(page.container.textContent).toContain("Initial card"));
  page.cards([createWorkboardCard({ title: "Updated card" })]);
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.cards.diagnostics.refresh") {
      throw new Error("Diagnostics unavailable");
    }
    return request(method, params);
  });
  page.request.mockClear();
  requireButton(page.container, "Refresh").click();
  await afterWorkboardUpdate(() => {
    expect(page.container.querySelector(".workboard-card h3")?.textContent).toBe("Updated card");
    expect(page.activeNotices().find(({ severity }) => severity === "error")?.message).toContain(
      "Diagnostics unavailable",
    );
    const refresh = requireButton(page.container, "Refresh");
    expect(refresh.disabled).toBe(false);
    expect(refresh.parentElement?.title).toBe("Workboard didn’t refresh fully");
  });
  expect(
    page.request.mock.calls
      .map(([method]) => method)
      .filter((method) => method.startsWith("workboard.")),
  ).toEqual(["workboard.cards.diagnostics.refresh", "workboard.cards.list"]);
});

it.each(["current first", "retired first"])(
  "keeps the reopened board's refresh status when list requests settle %s",
  async (order) => {
    const page = mountPage({ boardId: "orchard" });
    const boards = [
      { id: "orchard", name: "Orchard" },
      { id: "harbor", name: "Harbor" },
    ];
    const cards = boards.map(({ id, name }) =>
      createWorkboardCard({ id, title: `${name} task`, metadata: { automation: { boardId: id } } }),
    );
    const retired = createDeferred<unknown>();
    const current = createDeferred<unknown>();
    const list = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ cards, boards })
      .mockResolvedValueOnce({ cards, boards })
      .mockReturnValueOnce(retired.promise)
      .mockReturnValueOnce(current.promise)
      .mockRejectedValueOnce(new Error("Manual refresh failed"));
    const request = expectDefined(page.request.getMockImplementation(), "request implementation");
    page.request.mockImplementation((method, params) =>
      method === "workboard.cards.list" ? list() : request(method, params),
    );
    const refresh = () => requireButton(page.container, "Refresh");
    const alert = () => page.activeNotices().find(({ severity }) => severity === "error")?.message;
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await afterWorkboardUpdate(() => refresh().click());
    await afterWorkboardUpdate(() => expect(list).toHaveBeenCalledTimes(2));
    page.navigate("harbor");
    page.present(false);
    await afterWorkboardUpdate(() => expect(page.workboard.state.loading).toBe(false));
    page.present(true);
    await afterWorkboardUpdate(() => expect(list).toHaveBeenCalledTimes(3));

    if (order === "retired first") {
      retired.resolve({ cards: [] });
      await afterWorkboardUpdate(() => expect(page.workboard.state.loading).toBe(true));
    }
    current.reject(new Error("Board list unavailable"));
    await afterWorkboardUpdate(() => expect(alert()).toContain("Board list unavailable"));
    if (order === "current first") {
      retired.resolve({ cards: [] });
    }
    await afterWorkboardUpdate(() => {
      expect(page.container.querySelector(".workboard-page-title")?.textContent).toBe("Harbor");
      expect(
        Array.from(page.container.querySelectorAll(".workboard-card h3"), (el) => el.textContent),
      ).toEqual(["Harbor task"]);
      expect(alert()).toContain("Board list unavailable");
      expect(refresh().parentElement?.title).toBe("");
      expect(refresh().classList.contains("workboard-refresh--error")).toBe(false);
    });

    refresh().click();
    await afterWorkboardUpdate(() => {
      expect(alert()).toContain("Manual refresh failed");
      expect(refresh().parentElement?.title).toBe("Workboard didn’t refresh fully");
      expect(refresh().classList.contains("workboard-refresh--error")).toBe(true);
    });
    refresh().click();
    await afterWorkboardUpdate(() => {
      expect(alert()).toBeUndefined();
      expect(refresh().parentElement?.title).toContain("Updated");
      expect(refresh().classList.contains("workboard-refresh--error")).toBe(false);
    });
  },
);

it("releases listeners and stops refreshes when its mount is disposed", async () => {
  const page = mountPage({ connected: true });
  await afterWorkboardUpdate(() => expect(page.workboard.state.loaded).toBe(true));
  page.dispose();
  const count = page.request.mock.calls.length;
  page.fixture.emit("plugin.workboard.changed", { epoch: "current", revision: 9 });
  page.fixture.notify();
  await Promise.resolve();
  expect(page.request).toHaveBeenCalledTimes(count);
  expect(page.fixture.listeners.size).toBe(page.hostListeners);
  expect(page.fixture.events.get("plugin.workboard.changed")?.size).toBe(0);
  expect(page.container.childElementCount).toBe(0);
});

describe("selection reconciliation", () => {
  it.each(["scope", "board"] as const)(
    "preserves a submitted edit through %s changes and failed-save recovery",
    async (change) => {
      const page = mountPage();
      const card = createWorkboardCard({
        title: "Original task",
        notes: "Original notes",
        agentId: "writer",
        metadata: { automation: { boardId: "ops" } },
      });
      page.cards([card]);
      page.fixture.host.agents.setScope("writer");
      page.fixture.connection.connected = true;
      page.fixture.notify();
      await afterWorkboardUpdate(() => expect(page.workboard.state.loaded).toBe(true));
      const menu = openCardMenu(page.container.querySelector(".workboard-card")!);
      expectDefined(
        menu.querySelector<HTMLButtonElement>('button[aria-label="View details"]'),
        "open task details",
      ).click();
      await afterWorkboardUpdate(() =>
        expect(page.container.querySelector(".workboard-detail")).not.toBeNull(),
      );
      expectDefined(
        page.container.querySelector<HTMLButtonElement>(
          '.workboard-detail button[aria-label="Edit card"]',
        ),
        "edit the selected task",
      ).click();
      await afterWorkboardUpdate(() =>
        expect(page.container.querySelector(".workboard-draft")).not.toBeNull(),
      );
      const form = () =>
        expectDefined(
          page.container.querySelector<HTMLFormElement>(".workboard-draft"),
          "card editor",
        );
      const title = expectDefined(
        form().querySelector<HTMLInputElement>(".workboard-draft__title"),
        "draft title",
      );
      const notes = expectDefined(
        form().querySelector<HTMLTextAreaElement>(".workboard-draft__notes"),
        "draft notes",
      );
      title.value = "Submitted task";
      title.dispatchEvent(new InputEvent("input", { bubbles: true }));
      notes.value = "Keep these unsaved notes";
      notes.dispatchEvent(new InputEvent("input", { bubbles: true }));
      const pending = createDeferred<unknown>();
      let updateResult = pending.promise;
      const request = expectDefined(page.request.getMockImplementation(), "host request");
      page.request.mockImplementation((method) =>
        method === "workboard.cards.update" ? updateResult : request(method),
      );
      form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await afterWorkboardUpdate(() =>
        expect(page.request).toHaveBeenCalledWith("workboard.cards.update", {
          id: card.id,
          expectedUpdatedAt: card.updatedAt,
          patch: { title: title.value, notes: notes.value },
        }),
      );
      if (change === "scope") {
        page.fixture.host.agents.setScope("main");
      } else {
        page.navigate("product");
      }
      await Promise.resolve();
      const pendingTitle =
        page.container.querySelector<HTMLInputElement>(".workboard-draft__title")?.value;
      const pendingNotes =
        page.container.querySelector<HTMLTextAreaElement>(".workboard-draft__notes")?.value;
      const pendingBusy = form().getAttribute("aria-busy");
      const enabledControls = [
        ...form().querySelectorAll(
          "input:enabled, textarea:enabled, select:enabled, button:enabled",
        ),
      ];
      pending.reject(new Error("Save unavailable; retry this edit."));
      await afterWorkboardUpdate(() => {
        expect(page.workboard.state.draftSaving).toBe(false);
        expect(page.activeNotices()).toContainEqual(
          expect.objectContaining({
            severity: "error",
            placement: "action",
            message: "Save unavailable; retry this edit.",
          }),
        );
      });

      expect(pendingTitle).toBe("Submitted task");
      expect(pendingNotes).toBe("Keep these unsaved notes");
      expect(pendingBusy).toBe("true");
      expect(enabledControls).toHaveLength(0);
      expect(form().querySelector<HTMLInputElement>(".workboard-draft__title")?.value).toBe(
        "Submitted task",
      );
      expect(form().querySelector<HTMLTextAreaElement>(".workboard-draft__notes")?.value).toBe(
        "Keep these unsaved notes",
      );
      const saved = { ...card, title: title.value, notes: notes.value, updatedAt: 2 };
      updateResult = Promise.resolve({ card: saved });
      form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await afterWorkboardUpdate(() => expect(page.workboard.state.draftOpen).toBe(false));
      expect(
        page.request.mock.calls.filter(([method]) => method === "workboard.cards.update"),
      ).toHaveLength(2);
      expect(page.workboard.state.cards.find((entry) => entry.id === card.id)).toMatchObject(saved);
      expect(page.container.querySelector(".workboard-draft, .workboard-detail")).toBeNull();
      const main = expectDefined(
        page.container.querySelector(".workboard-main"),
        "filtered board content",
      );
      expect(main.textContent).not.toContain(saved.title);
    },
  );

  it("keeps a default-agent card's detail and draft when selecting its scope without metadata", async () => {
    const page = mountPage();
    const card = createWorkboardCard({ title: "Default-agent card" });
    page.cards([card]);
    page.fixture.connection.assistantAgentId = "research";
    vi.mocked(page.fixture.host.agents.refresh).mockRejectedValue(
      new Error("Agent metadata unavailable"),
    );
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await afterWorkboardUpdate(() =>
      expect(page.container.querySelector(".workboard-card")?.textContent).toContain(card.title),
    );
    openCardMenu(page.container.querySelector(".workboard-card")!)
      .querySelector<HTMLButtonElement>('button[aria-label="View details"]')!
      .click();
    await afterWorkboardUpdate(() =>
      expect(page.container.querySelector(".workboard-detail")).not.toBeNull(),
    );
    const selector = ".workboard-detail__note";
    const input = page.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    input.value = "Keep this draft";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(page.fixture.host.agents.defaultId).toBeNull();
    page.fixture.host.agents.setScope("research");
    await Promise.resolve();

    expect(
      page.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value,
    ).toBe("Keep this draft");
    expect(page.container.querySelector(".workboard-board")?.textContent).toContain(card.title);
    expect(page.fixture.host.agents.scopeId).toBe("research");
  });

  it("keeps only overlays inside scope main", async () => {
    const page = mountPage();
    page.workboard.state.cards = [createWorkboardCard({ id: "writer-card", agentId: "writer" })];
    page.fixture.host.agents.setScope("writer");
    await Promise.resolve();
    Object.assign(page.workboard.state, {
      detailCardId: "writer-card",
      detailCommentBody: "Draft comment",
      draftOpen: true,
      editingCardId: "writer-card",
    });
    page.fixture.host.agents.setScope("main");
    await Promise.resolve();
    expect(page.workboard.state.detailCardId).toBe(null);
    expect(page.workboard.state.detailCommentBody).toBe("");
    expect(page.workboard.state.draftOpen).toBe(false);
  });

  it("preserves a new-card draft across board navigation", async () => {
    const page = mountPage({ boardId: "ops" });
    Object.assign(page.workboard.state, { draftOpen: true, draftTitle: "New operations task" });
    page.navigate("product");
    await Promise.resolve();
    expect(page.workboard.state.draftOpen).toBe(true);
    expect(page.workboard.state.draftTitle).toBe("New operations task");
  });
});

it("saves explicit appearance clearing without sending legacy null values", async () => {
  const page = mountPage({ boardId: "planning" });
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation(async (method, params) =>
    method === "workboard.cards.list"
      ? {
          cards: [],
          boards: [
            {
              id: "planning",
              name: "Planning",
              icon: "rocket",
              color: "blue",
              total: 0,
              active: 0,
              archived: 0,
              byStatus: {},
            },
          ],
        }
      : request(method, params),
  );
  page.fixture.connection.connected = true;
  page.fixture.notify();
  const form = await openBoardEditor(page);
  const picker = expectDefined(
    form.querySelector<HTMLElement & Parameters<ControlUiComponents["mountAppearancePicker"]>[1]>(
      "[data-test-appearance-picker]",
    ),
    "board appearance picker",
  );
  picker.onChange({ icon: null, color: null });
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await afterWorkboardUpdate(() =>
    expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
      id: "planning",
      clearAppearance: ["icon", "color"],
    }),
  );
});

it("captures the board opener before the host dialog can defer mounting", async () => {
  const page = mountPage({ connected: true });
  const opener = await afterWorkboardUpdate(() =>
    expectDefined(
      page.container.querySelector<HTMLButtonElement>(".workboard-new-board"),
      "new board trigger",
    ),
  );
  opener.focus();
  opener.click();
  await afterWorkboardUpdate(() => {
    const props = vi.mocked(page.fixture.host.components.mountDialog).mock.lastCall?.[1];
    expect(props?.label).toBe("New board");
    expect(props?.returnFocusTarget).toBe(opener);
  });
});
