import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import * as derived from "../../lib/workboard/derived.ts";
import { loadWorkboard } from "../../lib/workboard/loading.ts";
import { resetWorkboardConnectionState } from "../../lib/workboard/runtime.ts";
import {
  createWorkboardCard,
  createWorkboardTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import * as viewHelpers from "./view-helpers.tsx";
import {
  type AgentPicker,
  openTestPopover,
  createWorkboardView,
  buttonByLabel,
  requireButton,
  textButton,
  filterPicker,
  statusButton,
} from "./view.test-support.ts";

describe("WorkboardView", () => {
  it.each(["__all__", "default"])(
    "keeps unread card results unknown in %s",
    async (boardFilter) => {
      const { state, host, container, renderView } = createWorkboardView();
      state.loaded = false;
      state.boardFilter = boardFilter;
      const first = Promise.withResolvers<unknown>();
      const client = createWorkboardTestClient(() => first.promise);
      renderView({ client });
      const loading = loadWorkboard({ host, client });
      renderView({ client });
      openTestPopover(requireButton(container, "Filters"));
      openTestPopover(requireButton(container, "Status: All work"));
      const resultContent =
        ".workboard-empty-state[role=status], .workboard-column, .workboard-filter-option__count, .workboard-mobile-status__count";
      expect.soft(container.querySelectorAll(resultContent)).toHaveLength(0);
      first.reject(new Error("Card inventory unavailable"));
      await loading;
      renderView({ client });
      expect.soft(container.querySelectorAll(resultContent)).toHaveLength(0);
      expect(state.error).toBe("Card inventory unavailable");
      expect(buttonByLabel(container, "Refresh")?.disabled).toBe(false);
      const card = createWorkboardCard();
      client.request.mockResolvedValue({ cards: [card] });
      await loadWorkboard({ host, client, force: true });
      renderView({ client });
      const retained = container.querySelector(".workboard-card");
      expect(retained?.textContent).toContain(card.title);
      resetWorkboardConnectionState(host);
      renderView({ client, connected: false });
      expect(container.querySelector(".workboard-card")).toBe(retained);
      client.request.mockResolvedValue({ cards: [], boards: [{ id: "default", total: 0 }] });
      await loadWorkboard({ host, client, force: true });
      state.query = "release";
      renderView({ client });
      expect(container.querySelector(".workboard-empty-state")?.textContent).toContain(
        "No cards match this view",
      );
      expect(container.querySelector(".workboard-filter-option__count")?.textContent).toBe("0");
      expect(container.querySelector(".workboard-mobile-status__count")?.textContent).toBe("0");
    },
  );

  it("keeps refresh context accessible while loading", async () => {
    const { state, container, renderView } = createWorkboardView();
    state.loading = true;
    state.lastRefreshAt = new Date("2026-06-03T18:47:00Z").getTime();
    renderView();
    expect(buttonByLabel(container, "Compact")).not.toBeNull();
    expect(
      container.querySelector(".workboard-refresh")?.parentElement?.getAttribute("title"),
    ).toContain("Refreshing");
    expect(container.querySelector(".workboard-refresh")?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".workboard-refresh")?.textContent).not.toContain("Refreshing");
    state.loading = false;
    state.lastRefreshError = "Card refresh unavailable";
    renderView();
    expect(container.querySelector(".workboard-refresh")?.parentElement?.title).toBe(
      "Workboard didn’t refresh fully",
    );
    expect(buttonByLabel(container, "Refresh")?.disabled).toBe(false);
    state.lastRefreshError = null;
    renderView();
    expect(container.querySelector(".workboard-refresh")?.parentElement?.title).not.toBe(
      "Workboard didn’t refresh fully",
    );
  });

  it("filters cards by multiple selected statuses from menu", () => {
    const { state, container, renderView } = createWorkboardView();
    state.cards = [
      createWorkboardCard({ id: "ready", title: "Ready card", status: "ready" }),
      createWorkboardCard({ id: "blocked", title: "Blocked card", status: "blocked" }),
      createWorkboardCard({ id: "done", title: "Done card", status: "done" }),
    ];
    renderView();
    const selectStatus = (label: string) =>
      textButton(
        expectDefined(
          container.querySelector<HTMLElement>('[role="dialog"][aria-label="Status"]'),
          '[role="dialog"][aria-label="Status"]',
        ),
        label === "All" ? "All work" : label,
      );
    selectStatus("Ready").click();
    renderView();
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Ready card");
    expect(container.querySelector(".workboard-board")?.textContent).not.toContain("Blocked card");
    selectStatus("Blocked").click();
    renderView();
    expect(state.statusFilter).toEqual(new Set(["ready", "blocked"]));
    expect(selectStatus("Ready").getAttribute("aria-pressed")).toBe("true");
    expect(selectStatus("Blocked").getAttribute("aria-pressed")).toBe("true");
    expect(selectStatus("All").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Blocked card");
    expect(container.querySelector(".workboard-board")?.textContent).not.toContain("Done card");
    selectStatus("All").click();
    renderView();
    expect(selectStatus("All").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Done card");
  });

  it("keeps zero-result status filters selectable and clearable", () => {
    const { state, container, renderView } = createWorkboardView();
    state.cards = [createWorkboardCard({ id: "ready", title: "Ready card", status: "ready" })];
    renderView();
    const running = statusButton(container, "Running");
    expect(running.disabled).toBe(false);
    running.click();
    renderView();
    expect(container.querySelector(".workboard-empty-state")?.textContent).toContain(
      "No cards match this view",
    );
    textButton(container.querySelector(".workboard-empty-state")!, "Clear filters").click();
    renderView();
    expect(state.statusFilter.size).toBe(0);
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Ready card");
  });

  it("keeps keyboard focus usable when search updates chips and chips are removed", async () => {
    const { state, container, renderView } = createWorkboardView();
    state.statusFilter = new Set(["ready", "blocked"]);
    state.priorityFilter = new Set(["high"]);
    state.searchOpen = true;
    renderView();
    const search = expectDefined(
      container.querySelector<HTMLInputElement>("#workboard-search-input"),
      "#workboard-search-input",
    );
    search.focus();
    search.value = "release";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    renderView();
    expect(document.activeElement).toBe(search);
    const removeSearch = requireButton(container, "Remove filter: Search: “release”");
    const visibleRect = new DOMRect(0, 0, 120, 32);
    const visibleRects = Object.assign([visibleRect], {
      item: (index: number) => (index === 0 ? visibleRect : null),
    });
    for (const chip of container.querySelectorAll<HTMLButtonElement>(
      ".workboard-filter-chip__remove",
    )) {
      vi.spyOn(chip, "getClientRects").mockReturnValue(visibleRects);
    }
    removeSearch.focus();
    removeSearch.click();
    renderView();
    await Promise.resolve();
    expect(state.query).toBe("");
    const removePriority = requireButton(container, "Remove filter: Priority: High");
    expect(document.activeElement).toBe(removePriority);
    expect(state.statusFilter).toEqual(new Set(["ready", "blocked"]));
    removePriority.click();
    renderView();
    await Promise.resolve();
    expect(document.activeElement).toBe(buttonByLabel(container, "Filters"));
    expect(container.querySelectorAll(".workboard-filter-chip")).toHaveLength(0);
  });

  it("clears the mobile agent chip through global scope without clearing other filters", () => {
    const onClearAgentScope = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope,
    });
    state.priorityFilter = new Set(["high"]);
    state.statusFilter = new Set(["ready"]);
    state.cards = [
      createWorkboardCard({
        id: "writer-card",
        title: "Writer card",
        agentId: "writer",
        status: "ready",
        priority: "high",
      }),
      createWorkboardCard({
        id: "main-card",
        title: "Main card",
        agentId: "main",
        status: "ready",
        priority: "high",
      }),
      createWorkboardCard({
        id: "low-card",
        title: "Low priority",
        agentId: "main",
        status: "ready",
        priority: "low",
      }),
    ];
    renderView();
    expect(container.querySelector(".workboard-board")?.textContent).not.toContain("Main card");
    requireButton(container, "Remove filter: Agent: writer").click();
    expect(onClearAgentScope).toHaveBeenCalledOnce();
    renderView({ scopeAgentId: null });
    expect(buttonByLabel(container, "Remove filter: Agent: writer")).toBeNull();
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Main card");
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Writer card");
    expect(container.querySelector(".workboard-board")?.textContent).not.toContain("Low priority");
    expect(state.priorityFilter).toEqual(new Set(["high"]));
    expect(state.statusFilter).toEqual(new Set(["ready"]));
  });

  it("explains cards hidden by the agent scope and offers to clear it", () => {
    const onClearAgentScope = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope,
    });
    state.cards = [
      createWorkboardCard({ id: "main-card", title: "Main card", agentId: "main" }),
      createWorkboardCard({ id: "unassigned-card", title: "Unassigned card" }),
    ];
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("No cards match this view");
    expect(empty.textContent).toContain("2 cards hidden by the current agent scope.");
    requireButton(empty, "Show all agents").click();
    expect(onClearAgentScope).toHaveBeenCalledOnce();
    renderView({ scopeAgentId: null });
    expect(container.querySelector(".workboard-empty-state")).toBeNull();
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Main card");
    expect(container.querySelector(".workboard-board")?.textContent).toContain("Unassigned card");
  });

  it("does not attribute cards hidden by other filters to the agent scope", () => {
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.cards = [
      createWorkboardCard({ id: "main-card", title: "Main card", agentId: "main" }),
      createWorkboardCard({ id: "writer-card", title: "Writer card", agentId: "writer" }),
    ];
    state.query = "main";
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("1 cards hidden by the current agent scope.");
    expect(empty.textContent).not.toContain("2 cards hidden");
  });

  it("does not count out-of-scope cards excluded by other filters", () => {
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.statusFilter = new Set(["ready"]);
    state.cards = [
      createWorkboardCard({
        id: "todo-main-card",
        title: "Todo main",
        agentId: "main",
        status: "todo",
      }),
      createWorkboardCard({
        id: "ready-main-card",
        title: "Ready main",
        agentId: "main",
        status: "ready",
      }),
    ];
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("1 cards hidden by the current agent scope.");
    expect(empty.textContent).not.toContain("2 cards hidden");
  });

  it.each([
    ["status", { statusFilter: new Set(["running"]) }],
    ["priority", { priorityFilter: new Set(["high"]) }],
    ["done period", { donePeriod: "week" }],
  ] as const)(
    "does not offer to clear the agent scope when the %s filter still hides the cards",
    (_name, filters) => {
      const { state, container, renderView } = createWorkboardView({
        scopeAgentId: "writer",
        agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
        onClearAgentScope: vi.fn(),
      });
      state.cards = [
        createWorkboardCard({ id: "main-1", title: "Main one", agentId: "main", status: "done" }),
        createWorkboardCard({ id: "main-2", title: "Main two", agentId: "main", status: "done" }),
      ];
      Object.assign(state, filters);
      renderView();
      const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
      expect(empty.textContent).not.toContain("hidden by the current agent scope");
      expect(empty.textContent).not.toContain("Show all agents");
      state.cards = [
        ...state.cards,
        createWorkboardCard({
          id: "main-3",
          title: "Main three",
          agentId: "main",
          status: "running",
          priority: "high",
        }),
      ];
      renderView();
      expect(container.querySelector(".workboard-empty-state")?.textContent).toContain(
        "1 cards hidden by the current agent scope.",
      );
    },
  );

  it("keeps keyboard focus on a surviving control when Show all agents removes its button", async () => {
    const onClearAgentScope = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope,
    });
    state.cards = [
      createWorkboardCard({ id: "main-1", title: "Main one", agentId: "main" }),
      createWorkboardCard({ id: "main-2", title: "Main two", agentId: "main" }),
    ];
    renderView();
    const showAll = requireButton(container, "Show all agents");
    showAll.focus();
    showAll.click();
    renderView();
    await Promise.resolve();
    expect(onClearAgentScope).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(buttonByLabel(container, "Filters"));
  });

  it("counts only same-board cards as scope-hidden through the shared scope predicate", () => {
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.boardFilter = "ops";
    state.cards = [
      createWorkboardCard({
        id: "main-ops",
        title: "Ops main card",
        agentId: "main",
        metadata: { automation: { boardId: "ops" } },
      }),
      createWorkboardCard({
        id: "main-other",
        title: "Other board main card",
        agentId: "main",
        metadata: { automation: { boardId: "other" } },
      }),
    ];
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("1 cards hidden by the current agent scope.");
    expect(empty.textContent).not.toContain("2 cards hidden");
  });

  it("does not compute the scope-hidden count while the board renders cards", () => {
    const health = vi.spyOn(derived, "workboardCardMatchesHealthKey");
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.attentionFilter = new Set(["stale"]);
    state.cards = [
      createWorkboardCard({
        id: "writer-stale",
        title: "Writer stale card",
        agentId: "writer",
        metadata: { stale: true },
      }),
      createWorkboardCard({
        id: "main-stale",
        title: "Main stale card",
        agentId: "main",
        metadata: { stale: true },
      }),
    ];
    renderView();
    expectDefined(container.querySelector('[data-card-id="writer-stale"]'), "writer card tile");
    expect(health.mock.calls.map(([card]) => card.id)).not.toContain("main-stale");
    health.mockRestore();
  });

  it("computes the scope-hidden count only for the filtered empty state", () => {
    const health = vi.spyOn(derived, "workboardCardMatchesHealthKey");
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.attentionFilter = new Set(["stale"]);
    state.cards = [
      createWorkboardCard({
        id: "main-stale",
        title: "Main stale card",
        agentId: "main",
        metadata: { stale: true },
      }),
    ];
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("1 cards hidden by the current agent scope.");
    expect(health.mock.calls.map(([card]) => card.id)).toContain("main-stale");
    health.mockRestore();
  });

  it("does not run text search on out-of-scope cards while the board renders", () => {
    const search = vi.spyOn(viewHelpers, "matchesCardQuery");
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.query = "alpha";
    state.cards = [
      createWorkboardCard({ id: "writer-alpha", title: "Alpha writer card", agentId: "writer" }),
      createWorkboardCard({ id: "main-alpha", title: "Alpha main card", agentId: "main" }),
    ];
    renderView();
    expectDefined(container.querySelector('[data-card-id="writer-alpha"]'), "writer card tile");
    expect(search.mock.calls.map(([card]) => card.id)).not.toContain("main-alpha");
    search.mockRestore();
  });

  it("runs the inverted-scope search for the count in the filtered empty state", () => {
    const search = vi.spyOn(viewHelpers, "matchesCardQuery");
    const { state, container, renderView } = createWorkboardView({
      scopeAgentId: "writer",
      agentsList: { defaultId: "main", agents: [{ id: "main" }, { id: "writer" }] },
      onClearAgentScope: vi.fn(),
    });
    state.query = "alpha";
    state.cards = [
      createWorkboardCard({ id: "main-alpha", title: "Alpha main card", agentId: "main" }),
    ];
    renderView();
    const empty = expectDefined(container.querySelector(".workboard-empty-state"), "empty state");
    expect(empty.textContent).toContain("1 cards hidden by the current agent scope.");
    expect(search.mock.calls.map(([card]) => card.id)).toContain("main-alpha");
    search.mockRestore();
  });

  it("keeps list group actions independent of its disclosure while collapsed", () => {
    const { state, container, renderView } = createWorkboardView({ canWrite: true });
    state.viewMode = "list";
    state.cards = [createWorkboardCard({ id: "todo-card", title: "Review notes", status: "todo" })];
    state.collapsedStatuses.add("todo");
    renderView();
    const group = expectDefined(
      container.querySelector<HTMLElement>('section[aria-label="Todo, 1"]'),
      'section[aria-label="Todo, 1"]',
    );
    const actions = expectDefined(
      group.querySelector<HTMLButtonElement>("button[popovertarget]"),
      "button[popovertarget]",
    );
    actions.click();
    expect(group.querySelector("h2 button")?.getAttribute("aria-expanded")).toBe("false");
    textButton(group, "Select all").click();
    renderView();
    expect(state.selectedCardIds).toEqual(new Set(["todo-card"]));
    expect(group.querySelector('[role="listitem"]')).toBeNull();
    requireButton(group, "New card in Todo").click();
    renderView();
    expect(state.draftOpen).toBe(true);
    expect(state.draftStatus).toBe("todo");
    expect(state.collapsedStatuses).toContain("todo");
  });

  it("toggles the same list disclosure after its collapsed state changes", () => {
    const { state, container, renderView } = createWorkboardView();
    state.viewMode = "list";
    state.cards = [createWorkboardCard({ status: "todo" })];
    renderView();
    const toggle = expectDefined(
      container.querySelector<HTMLButtonElement>('section[aria-label="Todo, 1"] h2 button'),
      "list disclosure",
    );
    toggle.click();
    renderView();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    renderView();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(state.collapsedStatuses.has("todo")).toBe(false);
  });

  it("supports showing, collapsing, and hiding empty columns", () => {
    const { state, container, renderView } = createWorkboardView({
      onRequestUpdate: () => undefined,
    });
    state.cards = [createWorkboardCard({ title: "Keep visible" })];
    renderView();
    expect(container.querySelectorAll(".workboard-column")).toHaveLength(9);
    expect(container.querySelector(".workboard-column--collapsed")).toBeNull();
    buttonByLabel(container, "Collapse empty")?.click();
    renderView();
    expect(state.emptyColumnMode).toBe("collapse");
    expect(container.querySelectorAll(".workboard-column")).toHaveLength(9);
    expect(container.querySelectorAll(".workboard-column--collapsed")).toHaveLength(8);
    expect(container.querySelector(".workboard-column--todo")?.classList).not.toContain(
      "workboard-column--collapsed",
    );
    buttonByLabel(container, "Collapse Todo column")?.click();
    renderView();
    expect(state.collapsedStatuses).toContain("todo");
    expect(container.querySelector(".workboard-column--todo")?.classList).toContain(
      "workboard-column--collapsed",
    );
    buttonByLabel(container, "Expand Todo column")?.click();
    renderView();
    expect(state.collapsedStatuses).not.toContain("todo");
    buttonByLabel(container, "Hide empty")?.click();
    renderView();
    expect(state.emptyColumnMode).toBe("hide");
    expect(container.querySelectorAll(".workboard-column")).toHaveLength(1);
    expect(container.querySelector(".workboard-column--todo")).not.toBeNull();
  });

  it.each([
    {
      name: "the selected named agent filter",
      scopeAgentId: null,
      agentFilter: "ops",
      expectedAgentId: "ops",
    },
    {
      name: "the unassigned default-agent filter",
      scopeAgentId: null,
      agentFilter: "default",
      expectedAgentId: "",
    },
    {
      name: "a selected named agent before its roster loads",
      scopeAgentId: "writer",
      agentFilter: "all",
      expectedAgentId: "writer",
    },
  ])("initializes new cards from $name", ({ scopeAgentId, agentFilter, expectedAgentId }) => {
    const { state, container, renderView } = createWorkboardView({
      agentsList: scopeAgentId
        ? null
        : {
            defaultId: "main",
            agents: [
              { id: "main", name: "Main" },
              { id: "writer", name: "Writer" },
              { id: "ops", name: "Ops" },
              { id: "workboard-dispatcher", kind: "system", name: "Dispatcher" },
            ],
          },
      ...(scopeAgentId ? { defaultAgentId: "main" } : {}),
      scopeAgentId,
    });
    state.agentFilter = agentFilter;
    renderView();
    container
      .querySelector<HTMLButtonElement>(".workboard-heading__actions .workboard-create")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    renderView();
    expect(state.draftOpen).toBe(true);
    expect(state.draftAgentId).toBe(expectedAgentId);
    expect(
      container.querySelector<
        HTMLElement & {
          value: string;
        }
      >(".workboard-draft .workboard-agent-select [data-test-agent-picker]")?.value,
    ).toBe(expectedAgentId);
  });

  it("keeps a new default-agent card visible in research scope before metadata loads", async () => {
    const created = createWorkboardCard({ id: "created", title: "New default-agent work" });
    const client = createWorkboardTestClient({ "workboard.cards.create": { card: created } });
    const { state, container, renderView } = createWorkboardView({
      client,
      defaultAgentId: "research",
      scopeAgentId: "research",
    });
    state.cards = [
      createWorkboardCard({ id: "assigned", title: "Assigned default work", agentId: "research" }),
      createWorkboardCard({ id: "other", title: "Other agent work", agentId: "writer" }),
    ];
    renderView();
    textButton(container, "New card").click();
    renderView();
    const title = expectDefined(
      container.querySelector<HTMLInputElement>(".workboard-draft__title"),
      ".workboard-draft__title",
    );
    title.value = created.title;
    title.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container
      .querySelector<HTMLFormElement>(".workboard-draft")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitForFast(() => expect(state.draftOpen).toBe(false));
    renderView();
    expect(client.request).toHaveBeenCalledWith(
      "workboard.cards.create",
      expect.objectContaining({ title: created.title, agentId: "" }),
    );
    expect(container.querySelector(".workboard-board")?.textContent).toContain(created.title);
    expect(container.querySelector(".workboard-board")?.textContent).not.toContain(
      "Other agent work",
    );
    statusButton(container, "Todo").click();
    renderView();
    statusButton(container, "All").click();
    renderView();
    expect(container.querySelector(".workboard-board")?.textContent).toContain(created.title);
    expect(container.querySelector(".workboard-board")?.textContent).toContain(
      "Assigned default work",
    );
  });

  it.each([0, 9, 14, 23])("shows board totals at every page boundary (order seed %i)", (seed) => {
    const { state, container, renderView } = createWorkboardView();
    state.boards = [
      { id: "default", total: 2, active: 2, archived: 0, byStatus: { todo: 2 } },
      { id: "empty", total: 0, active: 0, archived: 0, byStatus: {} },
    ];
    const remaining = [
      { board: "default", archived: false },
      { board: "default", archived: true },
      { board: "new", archived: false },
      { board: "new", archived: true },
    ];
    const seen: typeof remaining = [];
    let order = seed;
    while (remaining.length) {
      const index = order % remaining.length;
      order = Math.floor(order / remaining.length);
      const row = expectDefined(remaining.splice(index, 1)[0], "remaining card");
      seen.push(row);
      const card = createWorkboardCard({
        id: `card-${seen.length}`,
        position: seen.length,
        metadata: {
          automation: { boardId: row.board },
          ...(row.archived ? { archivedAt: 2 } : {}),
        },
      });
      state.cards = [...state.cards, card];
      state.nextCursor = remaining.length
        ? { id: card.id, position: card.position, createdAt: card.createdAt }
        : null;
      renderView();
      const { options } = filterPicker(container, "Filter by board");
      const description = (id: string) =>
        options.find((option) => option.value === id)?.description;
      const discovered = seen.filter((entry) => entry.board === "new");
      expect(description("default")).toBe(
        remaining.length ? "2 active · 2 total" : "1 active · 2 total",
      );
      expect(description("new")).toBe(
        discovered.length
          ? `${discovered.filter((entry) => !entry.archived).length} active · ${discovered.length} total`
          : undefined,
      );
    }
  });

  it.each(["board", "agent"] as const)("filters cards through the %s picker", (kind) => {
    const onNavigate = vi.fn();
    const { state, container, renderView } = createWorkboardView({
      ...(kind === "board" ? { onNavigate } : {}),
      agentsList:
        kind === "agent"
          ? {
              defaultId: "main",
              agents: [
                { id: "main", name: "Main" },
                { id: "ops", name: "Ops" },
              ],
            }
          : null,
    });
    if (kind === "board") {
      state.boards = [
        { id: "default", total: 1, active: 1, archived: 0, byStatus: { todo: 1 } },
        { id: "ops", name: "Operations", total: 1, active: 1, archived: 0, byStatus: { todo: 1 } },
        {
          id: "archive",
          name: "Old work",
          total: 0,
          active: 0,
          archived: 0,
          byStatus: {},
          archivedAt: 7,
        },
      ];
    }
    const hiddenTitle = kind === "board" ? "Default work" : "Main work";
    state.cards = [
      createWorkboardCard({
        title: hiddenTitle,
        ...(kind === "board" ? { id: "card-default" } : { agentId: "main" }),
      }),
      createWorkboardCard({
        id: kind === "board" ? "card-ops" : "card-2",
        title: "Ops work",
        position: 2000,
        ...(kind === "board"
          ? { metadata: { automation: { boardId: "ops" } } }
          : { agentId: "ops" }),
      }),
    ];
    if (kind === "agent") {
      state.cards.push(
        createWorkboardCard({
          id: "card-3",
          title: "Dispatcher work",
          agentId: "workboard-dispatcher",
          position: 3000,
        }),
      );
    }
    renderView();
    const picker = filterPicker(container, kind === "board" ? "Filter by board" : "Agent");
    if (kind === "board") {
      expect(picker.options.map((option) => option.label)).toEqual(
        expect.arrayContaining(["Default board", "Operations (ops)", "Old work (archive)"]),
      );
    } else {
      for (const label of [
        "All agents",
        "Unassigned (uses Main)",
        "Main (default)",
        "Ops",
        "workboard-dispatcher (not configured)",
      ]) {
        expect(picker.options.map((option) => option.label)).toContain(label);
      }
    }
    picker.onSelect("ops");
    renderView();
    expect(container.textContent).not.toContain(hiddenTitle);
    expect(container.textContent).toContain("Ops work");
    if (kind === "board") {
      expect(onNavigate).toHaveBeenCalledWith("ops");
    } else {
      expect(state.agentFilter).toBe("ops");
      filterPicker(container, "Agent").onSelect("workboard-dispatcher");
      renderView();
      expect(container.textContent).not.toContain("Ops work");
      expect(container.textContent).toContain("Dispatcher work");
      expect(state.agentFilter).toBe("workboard-dispatcher");
    }
  });

  it("limits assignment choices to configured agents and preserves an unknown current assignee", () => {
    const { state, container, renderView } = createWorkboardView({
      agentsList: {
        defaultId: "main",
        agents: [
          { id: "main", name: "Main" },
          { id: "main", name: "Main duplicate" },
          { id: "ops", name: "Ops" },
        ],
      },
    });
    state.draftOpen = true;
    state.draftTitle = "Assign me";
    state.draftAgentId = "workboard-dispatcher";
    state.cards = [createWorkboardCard({ title: "Assign me", agentId: "workboard-dispatcher" })];
    renderView();
    const draft = container.querySelector<HTMLElement>(".workboard-draft");
    const agentSelect = expectDefined(
      draft?.querySelector<AgentPicker>(".workboard-agent-select [data-test-agent-picker]"),
      ".workboard-agent-select [data-test-agent-picker]",
    );
    expect(agentSelect?.options.map((option) => option.label)).toEqual([
      "Main",
      "Main",
      "Ops",
      "workboard-dispatcher (not configured)",
    ]);
    expect(agentSelect?.options.find((option) => option.label === "Main")?.badge).toBe("Default");
    expect(agentSelect?.options.find((option) => option.label === "Ops")?.badge).toBeUndefined();
    expect(agentSelect.options.find((option) => option.value === "main")?.badge).toBeUndefined();
    agentSelect.onSelect("");
    renderView();
    expect(state.draftAgentId).toBe("");
    expect(agentSelect.value).toBe("");
  });

  it("keeps inherited detail assignment current across default and connection changes", async () => {
    const card = createWorkboardCard({ agentId: "ops" });
    const client = createWorkboardTestClient({
      "workboard.cards.update": { card: createWorkboardCard({ updatedAt: 2 }) },
    });
    const agents = [
      { id: "main", name: "Main" },
      { id: "ops", name: "Ops" },
    ];
    const { state, container, renderView } = createWorkboardView({
      client,
      agentsList: { defaultId: "main", agents },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView();
    const picker = expectDefined(
      container.querySelector<AgentPicker>(
        ".workboard-detail__agent-picker [data-test-agent-picker]",
      ),
      ".workboard-detail__agent-picker [data-test-agent-picker]",
    );
    expect(picker.options.find((option) => option.value === "")).toMatchObject({
      label: "Main",
      badge: "Default",
    });
    picker.onSelect("");
    await vi.waitFor(() => expect(state.cards[0]?.agentId).toBeUndefined());
    expect(client.request).toHaveBeenCalledWith("workboard.cards.update", {
      id: card.id,
      expectedUpdatedAt: card.updatedAt,
      patch: { agentId: "" },
    });
    renderView({ agentsList: { defaultId: "ops", agents } });
    expect(picker.value).toBe("");
    expect(picker.options.find((option) => option.value === picker.value)).toMatchObject({
      label: "Ops",
      badge: "Default",
    });
    renderView({ connected: false });
    expect(picker.disabled).toBe(true);
    renderView({ client: null });
    expect(picker.disabled).toBe(true);
    renderView();
    expect(picker.disabled).toBe(false);
  });
});
