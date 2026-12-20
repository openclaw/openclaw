/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  disposeSessionViews,
  renderSessionsView,
  buildMultiResult,
  buildProps,
  buildResult,
} from "./view.test-support.tsx";

type SessionRow = Parameters<typeof buildResult>[0];
const createRow = (key: string, overrides: Partial<SessionRow> = {}): SessionRow => ({
  key,
  kind: "direct",
  ...overrides,
});
function renderView(
  result: Parameters<typeof buildProps>[0] | SessionRow | SessionRow[],
  overrides: Partial<ReturnType<typeof buildProps>> = {},
) {
  const list = Array.isArray(result)
    ? buildMultiResult(result)
    : "sessions" in result
      ? result
      : buildResult(result);
  renderSessionsView({ ...buildProps(list), ...overrides }, container);
}
const renderSettled = async (...args: Parameters<typeof renderView>) => {
  renderView(...args);
  await Promise.resolve();
};

let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
});
afterEach(() => {
  disposeSessionViews();
  container.remove();
});
const query = (selector: string, root: ParentNode = container) => root.querySelector(selector);
const queryAll = <T extends Element = Element>(selector: string, root: ParentNode = container) =>
  root.querySelectorAll<T>(selector);
const attr = (selector: string, name: string) => query(selector)?.getAttribute(name);
const text = (selector: string, root: ParentNode | null | undefined = container) =>
  root?.querySelector(selector)?.textContent?.trim();
const texts = (selector: string, root: ParentNode = container) =>
  [...queryAll(selector, root)].map((el) => el.textContent?.trim());
const expectTexts = (selector: string, expected: string[], root?: ParentNode) =>
  expect(texts(selector, root)).toEqual(expected);
const getButton = (selector: string) => container.querySelector<HTMLButtonElement>(selector);
const getInput = (selector: string) => container.querySelector<HTMLInputElement>(selector);
const titles = () => texts(".session-row .session-row__title");
function choose(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function dropOn(target: Element | null, types: string[], data: Record<string, string>) {
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", {
    value: { types, getData: (type: string) => data[type] ?? "" },
  });
  target?.dispatchEvent(drop);
}
const escapeKey = (options: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });

describe("sessions view", () => {
  it("retains accepted empty controls during refresh but retires them with the query", async () => {
    document.body.append(container);
    const result = buildMultiResult([]);
    const initial = { searchQuery: "missing", roster: Promise.resolve(null) };
    renderView(result, initial);
    await vi.waitFor(() => expect(query(".sessions-empty button")).not.toBeNull());
    const button = getButton(".sessions-empty button")!;
    button.focus();
    const pending = createDeferred<null>();
    onTestFinished(() => pending.resolve(null));
    renderView(result, { ...initial, roster: pending.promise, loading: true });
    flush();
    expect(query(".sessions-empty button")).toBe(button);
    expect(document.activeElement).toBe(button);
    renderView(result, { ...initial, roster: pending.promise, error: "Access denied" });
    flush();
    expect(query(".sessions-empty")).toBeNull();
    renderView(result, { ...initial, result: null, roster: pending.promise, loading: true });
    flush();
    expect(query(".sessions-empty")).toBeNull();
    expect(queryAll(".session-row--skeleton")).toHaveLength(4);
  });

  it("uses current callbacks on retained buttons", async () => {
    const callbacks = () => ({
      onShowMore: vi.fn(),
      onDeleteAllArchived: vi.fn(),
      onClearFilters: vi.fn(),
    });
    const initial = callbacks();
    const current = callbacks();
    const result = {
      ...buildResult(createRow("archived", { archived: true })),
      hasMore: true,
      nextOffset: 1,
    };
    renderView(result, { statusFilter: "archived", ...initial });
    await Promise.resolve();
    const loadMore = expectDefined(getButton(".sessions-load-more button"), "load more");
    const deleteArchived = expectDefined(
      getButton("#sessions-filter-popover button.danger"),
      "delete archived",
    );
    await vi.waitFor(() => expect(initial.onShowMore).toHaveBeenCalledWith(true));
    initial.onShowMore.mockClear();
    renderView(result, { statusFilter: "archived", ...current });
    expect(getButton(".sessions-load-more button")).toBe(loadMore);
    loadMore.click();
    deleteArchived.click();
    expect(current.onShowMore).toHaveBeenCalledWith(true);
    expect(current.onDeleteAllArchived).toHaveBeenCalledOnce();
    expect(initial.onShowMore).not.toHaveBeenCalled();
  });

  it("renders loaded rows in steps before asking the Gateway for more", async () => {
    const onShowMore = vi.fn();
    const rows = Array.from({ length: 60 }, (_, index) =>
      createRow("agent:main:row-" + index, { updatedAt: 100 - index }),
    );
    const result = { ...buildMultiResult(rows), hasMore: true, nextOffset: 60 };
    await renderSettled(result, { onShowMore, visibleRows: 50 });
    expect(queryAll(".session-row")).toHaveLength(50);
    getButton(".sessions-load-more button")?.click();
    expect(onShowMore).toHaveBeenLastCalledWith(false);
    await renderSettled(result, { onShowMore, visibleRows: 100 });
    expect(queryAll(".session-row")).toHaveLength(60);
    getButton(".sessions-load-more button")?.click();
    expect(onShowMore).toHaveBeenLastCalledWith(true);
  });

  it("shows the row agent when no person is attributed", () => {
    renderView([
      createRow("agent:main:chat-one"),
      createRow("agent:research:chat-two"),
      createRow("legacy-chat", { agentId: "research" }),
    ]);
    expect(
      [...queryAll(".session-row .session-row__agent")].map((avatar) =>
        avatar.getAttribute("aria-label"),
      ),
    ).toEqual(["main", "research", "research"]);
    expect(queryAll("table, th, .agent-row-chip")).toHaveLength(0);
  });

  it("opens the session from the row link with the stored face", async () => {
    const onNavigateToChat = vi.fn();
    await renderSettled(
      createRow("agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef", {
        boardFace: "dashboard",
        updatedAt: 1,
      }),
      { onNavigateToChat },
    );
    expect(attr(".session-row__main", "href")).toBe(
      "/dashboard/main/1234567890abcdef1234567890abcdef",
    );
    getButton(".session-row__main")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(onNavigateToChat).toHaveBeenCalledWith(
      "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
    );
  });

  it("shows only real facts on line 2 and one state per row", async () => {
    const now = Date.now();
    await renderSettled([
      createRow("agent:main:research", {
        label: "Research notes",
        category: "Research",
        worktree: { id: "wt", branch: "research/nav-labels", repoRoot: "~/Code/openclaw" },
        status: "running",
        hasActiveRun: true,
        updatedAt: now,
      }),
      createRow("agent:main:whatsapp:group:family", {
        label: "Family",
        kind: "group",
        channel: "whatsapp",
        participants: [{ identity: { type: "profile", id: "profile-ada" } }],
        unread: true,
        updatedAt: now - 1,
      }),
      createRow("agent:main:cron:digest", { label: "Digest", updatedAt: now - 2 }),
      createRow("agent:main:failed", {
        label: "Failed run",
        status: "failed",
        updatedAt: now - 3,
      }),
      createRow("agent:main:idle", { label: "Idle", updatedAt: now - 2 * 60 * 60_000 }),
      createRow("agent:main:waiting", {
        label: "Waiting run",
        status: "queued",
        hasActiveRun: true,
        updatedAt: now - 4,
      }),
    ]);
    const row = (title: string) =>
      expectDefined(
        [...queryAll(".session-row")].find((element) => element.textContent?.includes(title)),
        title,
      );
    expectTexts(".session-row__fact", ["Research", "research/nav-labels"], row("Research notes"));
    expect(query(".session-row__fact--mono", row("Research notes"))?.textContent).toBe(
      "research/nav-labels",
    );
    expectTexts(".session-row__fact", ["via WhatsApp"], row("Family"));
    expectTexts(".session-row__fact", ["via automation"], row("Digest"));
    expect(query(".session-row__facts", row("Idle"))).toBeNull();
    expect(row("Research notes").textContent).not.toContain("agent:main");
    expect(query(".session-row__spinner", row("Research notes"))).not.toBeNull();
    expect(query(".session-row__unread", row("Family"))).not.toBeNull();
    expect(query(".session-row__error", row("Failed run"))?.getAttribute("aria-label")).toBe(
      "Failed",
    );
    expect(text(".session-row__time", row("Idle"))).toBe("2h");
    expect(queryAll(".session-row__state > *", row("Idle"))).toHaveLength(1);
    expect(query(".session-row__spinner", row("Waiting run"))?.getAttribute("aria-label")).toBe(
      "Running",
    );
    expect(row("Waiting run").textContent).not.toContain("Queued");
  });

  it("shows unread activity only for the viewer's own or participating sessions", async () => {
    const profile = (id: string) => ({ type: "profile" as const, id });
    const actor = (id: string) => ({ type: "human" as const, id, identity: profile(id) });
    const row = (key: string, facts: Partial<SessionRow>) =>
      createRow(key, { unread: true, updatedAt: Date.now() - 3_600_000, ...facts });
    const result = buildMultiResult([
      row("created", { createdActor: actor("ada"), owner: { actor: actor("sam") } }),
      row("assigned", { owner: { actor: actor("ada") } }),
      row("joined", {
        participants: [{ identity: profile("sam") }],
        expandedParticipants: [{ identity: profile("sam") }, { identity: profile("ada") }],
      }),
      row("unrelated", {
        createdActor: actor("sam"),
        participants: [{ identity: { type: "agent", id: "ada" } }],
      }),
      row("read", { createdActor: actor("ada"), unread: false }),
    ]);
    for (const [viewerProfileId, unreadKeys] of [
      ["ada", ["created", "assigned", "joined"]],
      ["sam", ["created", "joined", "unrelated"]],
      [null, []],
    ] as const) {
      await renderSettled(result, { viewerProfileId });
      const rows = [...queryAll<HTMLElement>(".session-row")];
      expect(rows).toHaveLength(5);
      for (const element of rows) {
        const personalUnread = unreadKeys.some((key) => key === element.dataset.sessionKey);
        expect(element.classList.contains("session-row--unread")).toBe(personalUnread);
        expect(query('[aria-label="Unread"]', element) !== null).toBe(personalUnread);
        expect(text(".session-row__time", element)).toBe(personalUnread ? undefined : "1h");
      }
    }
  });

  it("leads with the identified person, otherwise the agent", async () => {
    await renderSettled([
      createRow("agent:main:ada", {
        label: "Ada's session",
        updatedAt: 2,
        createdActor: { type: "human", id: "profile-ada", label: "Ada Lovelace" },
      }),
      createRow("agent:main:spawned", {
        label: "Spawned",
        updatedAt: 1,
        createdActor: { type: "agent", id: "main", label: "Molty" },
      }),
      createRow("agent:main:unknown-person", {
        label: "Unidentified person",
        updatedAt: 0,
        createdActor: { type: "human", label: "Guest" },
      }),
    ]);
    const [human, agent, unidentified] = [...queryAll(".session-row")];
    expect(query(".session-owner-chip", human!)?.getAttribute("aria-label")).toBe(
      "Created by Ada Lovelace",
    );
    for (const row of [agent!, unidentified!]) {
      expect(query(".session-owner-chip", row)).toBeNull();
      expect(query(".session-row__lead > .session-row__agent:only-child", row)).not.toBeNull();
    }
  });

  it("groups pinned sessions first, then by day", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const now = new Date(2026, 11, 6, 15).getTime();
    vi.setSystemTime(now);
    await renderSettled(
      [
        createRow("agent:main:today", { label: "Today work", updatedAt: now - 60_000 }),
        createRow("agent:main:yesterday", {
          label: "Yesterday work",
          updatedAt: now - 24 * 60 * 60_000,
        }),
        createRow("agent:main:pinned", { label: "Pinned work", updatedAt: now - 3_600_000 }),
      ],
      { groupBy: "date", personalSidebarEntries: ["session:agent:main:pinned"] },
    );
    expectTexts(".session-list__heading", ["Pinned", "Today", "Yesterday"]);
    expect(titles()).toEqual(["Pinned work", "Today work", "Yesterday work"]);
  });

  it("releases visible places and selects only visible roots when Pinned is collapsed", async () => {
    const onSelectPage = vi.fn();
    await renderSettled([createRow("pin"), createRow("recent")], {
      personalSidebarEntries: ["session:pin"],
      visibleRows: 1,
      onSelectPage,
    });
    const toggle = expectDefined(getButton("button.session-list__heading"), "Pinned disclosure");
    expect(titles()).toEqual(["pin"]);
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(titles()).toEqual(["recent"]);
    expect(query(".sessions-load-more")).toBeNull();
    getButton(".sessions-select")!.click();
    flush();
    getButton(".sessions-selection__all")!.click();
    expect(onSelectPage).toHaveBeenCalledWith(["recent"]);
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(titles()).toEqual(["pin"]);
  });

  it("names agent groups before identity hydration and distinguishes matches", async () => {
    const rows = ["design-ops", "editor-east", "editor-west", "intake-bot"].map((id) =>
      createRow("agent:" + id + ":main"),
    );
    const options = {
      agents: [
        { id: "design-ops", name: "Design desk" },
        { id: "editor-east", identity: { name: "Editorial" } },
        { id: "editor-west", name: "Editorial" },
      ],
      groupBy: "agent" as const,
    };
    await renderSettled(rows, options);
    expectTexts(".session-list__heading", [
      "Design desk",
      "Editorial (editor-east)",
      "Editorial (editor-west)",
      "intake-bot",
    ]);
    await renderSettled(rows, {
      ...options,
      agentIdentityById: {
        "design-ops": { agentId: "design-ops", name: "Workspace alias", emoji: "🎨" },
        "intake-bot": { agentId: "intake-bot", name: "Assistant", nameSource: "default" },
      },
    });
    expect(texts(".session-list__heading")[0]).toBe("🎨 Design desk");
  });

  it("offers person grouping and labels the durable profile", async () => {
    await renderSettled(
      [
        createRow("agent:main:ada", {
          updatedAt: 2,
          owner: {
            actor: {
              type: "human",
              id: "profile-ada",
              label: "Ada Lovelace",
              identity: { type: "profile", id: "profile-ada" },
            },
          },
        }),
        createRow("agent:main:ownerless", { updatedAt: 1 }),
      ],
      { groupBy: "person" },
    );
    expect(text('#sessions-filter-popover option[value="person"]')).toBe("Person");
    expectTexts(".session-list__heading", ["Ada Lovelace", "Ungrouped"]);
  });

  it("opens the session menu from the kebab and row context-menu shortcuts", async () => {
    const onOpenSessionMenu = vi.fn();
    const session = createRow("agent:main:dashboard:1", {
      displayName: "Launch notes",
      updatedAt: Date.now(),
    });
    await renderSettled(session, { onOpenSessionMenu });
    expect(getButton('button[aria-label="Archive: Launch notes"]')).not.toBeNull();
    const menuButton = expectDefined(
      getButton('button[aria-label="Open session menu: Launch notes"]'),
      "session menu",
    );
    expect(menuButton.getAttribute("aria-haspopup")).toBe("menu");
    const expectMenuCall = (call: number, x: number, y: number, trigger: Element | null) =>
      expect(onOpenSessionMenu).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({ key: session.key }),
        { x, y },
        trigger,
      );
    menuButton.click();
    expectMenuCall(1, expect.any(Number), expect.any(Number), menuButton);
    const row = expectDefined(query(".session-row"), "session row");
    const contextMenu = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 123,
      clientY: 45,
    });
    row.dispatchEvent(contextMenu);
    expectMenuCall(2, 123, 45, null);
    expect(contextMenu.defaultPrevented).toBe(true);
    const keyboardContextMenu = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "F10",
      shiftKey: true,
    });
    expectDefined(query(".session-row__main"), "row link").dispatchEvent(keyboardContextMenu);
    expectMenuCall(3, expect.any(Number), expect.any(Number), menuButton);
    expect(keyboardContextMenu.defaultPrevented).toBe(true);
  });

  it("archives one row through the row action", async () => {
    const onArchive = vi.fn(async () => undefined);
    const row = createRow("agent:main:notes", { label: "Notes", updatedAt: 1 });
    await renderSettled(row, { onArchive });
    getButton('button[aria-label="Archive: Notes"]')?.click();
    expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({ key: row.key }));
  });

  it("does not import a historical shared pin into an empty personal layout", async () => {
    await renderSettled([
      createRow("newer", { updatedAt: 200 }),
      createRow("pinned", { updatedAt: 100, pinned: true, pinnedAt: 300 }),
    ]);
    expect(titles()).toEqual(["newer", "pinned"]);
    expect(query(".session-list__heading")).toBeNull();
  });

  it("keeps eligible personal pins in sidebar order before sorting, including after a reorder", async () => {
    const rows = [
      createRow("rail", { updatedAt: 100 }),
      createRow("a", { updatedAt: 50 }),
      createRow("z", { updatedAt: 1 }),
      createRow("archived", { updatedAt: 30, archived: true }),
    ];
    await renderSettled(rows, {
      personalSidebarEntries: [
        "session-rail:rail",
        "session:missing",
        "session:archived",
        "session:z",
        "session:a",
      ],
    });
    expect(titles()).toEqual(["z", "a", "rail", "archived"]);
    expectTexts(".session-list__heading", ["Pinned"]);
    expect(texts(".session-row__title", query(".session-list__group")!)).toEqual(["z", "a"]);
    await renderSettled(rows, {
      personalSidebarEntries: ["session:a", "session:z"],
      sortColumn: "key",
      sortDir: "asc",
    });
    expect(titles()).toEqual(["a", "z", "archived", "rail"]);
  });

  it("returns two snoozed pins to their saved positions on successive deadlines without new inputs", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(1_000);
    await renderSettled(
      [
        createRow("ordinary", { updatedAt: 100 }),
        createRow("second", { updatedAt: 50, snoozedUntil: 2_000 }),
        createRow("first", { updatedAt: 1, snoozedUntil: 3_000 }),
      ],
      { personalSidebarEntries: ["session:first", "session:second"] },
    );
    expect(titles()).toEqual(["ordinary", "second", "first"]);
    vi.advanceTimersByTime(1_001);
    flush();
    expect(titles()).toEqual(["second", "ordinary", "first"]);
    vi.advanceTimersByTime(1_000);
    flush();
    expect(titles()).toEqual(["first", "second", "ordinary"]);
  });

  it("keeps a moved chat's helpers with its current row and preserves unrelated copies", async () => {
    const source = createRow("agent:main:dashboard:source", {
      sessionId: "original",
      label: "Birch Ledger",
    });
    const copy = createRow("agent:main:dashboard:current", {
      label: "Birch Ledger",
      sessionId: "middle",
      workflowContinuation: true,
      forkSource: { sessionKey: source.key, sessionId: "original" },
    });
    const other = createRow("agent:main:dashboard:other", { label: "Birch Ledger" });
    const helper = createRow("agent:main:subagent:scan", { spawnedBy: source.key });
    const keys = () =>
      [...queryAll(".session-row")].map((row) => row.getAttribute("data-session-key"));
    const latest = createRow("agent:main:dashboard:latest", {
      workflowContinuation: true,
      forkSource: { sessionKey: copy.key, sessionId: "middle" },
      backgroundStatus: "done",
    });
    await renderSettled([source, { ...copy, movedRunId: "inventory" }, latest, other, helper], {
      personalSidebarEntries: [`session:${source.key}`],
    });
    expect(text(".session-list__heading")).toBe("Pinned");
    expect(keys()).toEqual([latest.key, other.key]);
    expect(text(".session-subagents-toggle")).toBe("1 subagent");
    expect(query(".session-row__spinner", query(".session-row")!)).not.toBeNull();
    await renderSettled([{ ...source, sessionId: "replacement" }, copy]);
    expect(keys()).toEqual([source.key, copy.key]);
    expect(query(".session-row__spinner")).toBeNull();
    const onNavigateToChat = vi.fn();
    const backgroundChatKey = "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef";
    await renderSettled(
      { ...source, backgroundChatKey },
      {
        onNavigateToChat,
        searchQuery: "Birch Ledger",
      },
    );
    expect(attr(".session-row__main", "href")).toContain("1234567890abcdef1234567890abcdef");
    getButton(".session-row__main")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(onNavigateToChat).toHaveBeenCalledWith(backgroundChatKey);
  });

  it("keeps subagents off partial pages and follows their parent across updates", async () => {
    const parent = createRow("agent:main:dashboard:plan", { label: "Plan", spawnedBy: "main" });
    const child = createRow("agent:main:subagent:one", { label: "Scan", spawnedBy: parent.key });
    const rows = [
      child,
      createRow("subagent:unknown"),
      createRow("subagent:a", { spawnedBy: "subagent:b" }),
      createRow("subagent:b", { spawnedBy: "subagent:a" }),
      createRow("agent:main:worker", { spawnedBy: child.key }),
    ];
    const onShowMore = vi.fn();
    await renderSettled(
      { ...buildMultiResult(rows), hasMore: true, nextOffset: rows.length },
      { onShowMore },
    );
    expect(titles()).toEqual([]);
    expect(query(".sessions-empty")).toBeNull();
    await vi.waitFor(() => expect(onShowMore).toHaveBeenCalledWith(true));
    await renderSettled([...rows, parent], { visibleRows: 1 });
    expect(titles()).toEqual(["Plan"]);
    expect(text(".session-subagents-toggle")).toBe("2 subagents");
    expect(query(".sessions-load-more")).toBeNull();
    await renderSettled(rows, { searchQuery: "Scan", includeGlobal: true, groupBy: "agent" });
    expect(titles()).toEqual([]);
    expect(query(".sessions-empty button")).not.toBeNull();
    expect(query(".session-list__group")).toBeNull();
  });

  it("folds loaded subagents under their parent, collapsed by default", async () => {
    const parent = createRow("agent:main:main", { label: "Inventory", updatedAt: 30 });
    await renderSettled([
      parent,
      createRow("agent:main:subagent:one", {
        label: "Scan routes",
        spawnedBy: parent.key,
        model: "gpt-5.5",
        status: "running",
        hasActiveRun: true,
        updatedAt: 20,
      }),
      createRow("agent:main:subagent:two", {
        label: "Check contrast",
        parentSessionKey: "agent:main:subagent:one",
        status: "failed",
        updatedAt: 10,
      }),
      createRow("agent:main:subagent:orphan", {
        label: "Orphan",
        spawnedBy: "agent:main:missing",
        updatedAt: 5,
      }),
    ]);
    expect(titles()).toEqual(["Inventory"]);
    const toggle = expectDefined(getButton(".session-subagents-toggle"), "subagent toggle");
    expect(toggle.textContent?.trim()).toBe("2 subagents");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(query(".session-subagents")).toBeNull();
    expect(query(".session-row__spinner", query(".session-row")!)).toBeNull();
    toggle.click();
    flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expectTexts(".session-subagent .session-row__title", ["Scan routes", "Check contrast"]);
    expectTexts(".session-subagent .session-row__fact", ["gpt-5.5"]);
    expect(queryAll(".session-subagent .session-row__spinner")).toHaveLength(1);
    expect(queryAll(".session-subagent .session-row__error")).toHaveLength(1);
  });

  it.each([25, 100, 500])(
    "updates one of %i siblings without recopying earlier children",
    async (count) => {
      const parent = createRow("agent:main:parent");
      const children = Array.from({ length: count }, (_, index) =>
        createRow("agent:main:subagent:" + index, {
          spawnedBy: parent.key,
          label: "Child " + index,
        }),
      );
      await renderSettled([parent, ...children]);
      const toggle = expectDefined(getButton(".session-subagents-toggle"), "subagent toggle");
      for (const index of [count - 1, count - 2]) {
        children[index] = { ...children[index]!, label: "Updated " + index };
        const rows = [parent, ...children];
        using writes = vi.spyOn(Map.prototype, "set");
        renderView(rows);
        const childBuckets = writes.mock.calls.filter(
          ([key, bucket]) =>
            key === parent.key && Array.isArray(bucket) && bucket[0] === children[0],
        );
        expect(childBuckets.length).toBeLessThanOrEqual(1);
        expect(getButton(".session-subagents-toggle")).toBe(toggle);
      }
      toggle.click();
      flush();
      expectTexts(
        ".session-subagent .session-row__title",
        children.map((row) => row.label!),
      );
    },
  );

  it("selects in place and acts on the selection", async () => {
    document.body.append(container);
    const props = {
      onToggleSelect: vi.fn(),
      onSelectPage: vi.fn(),
      onDeselectAll: vi.fn(),
      onDeleteSelected: vi.fn(),
      onArchiveSelected: vi.fn(async () => "completed" as const),
    };
    const rows = [
      createRow("agent:main:one", { label: "One", updatedAt: 2, parentSessionKey: "fork-source" }),
      createRow("agent:main:two", {
        label: "Two",
        updatedAt: 1,
        category: "Project",
        spawnedBy: "main",
      }),
      createRow("agent:main:subagent:missing", { spawnedBy: "other" }),
    ];
    await renderSettled(rows, props);
    expect(queryAll(".session-row input[type=checkbox]")).toHaveLength(0);
    getButton(".sessions-select")?.click();
    flush();
    expect(queryAll(".session-row input[type=checkbox]")).toHaveLength(2);
    expect(queryAll(".session-row__agent")).toHaveLength(0);
    expect(query(".sessions-search")).toBeNull();
    query(".session-row__main")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(props.onToggleSelect).toHaveBeenCalledWith("agent:main:one");
    getButton(".sessions-selection__all")?.click();
    expect(props.onSelectPage).toHaveBeenCalledWith(["agent:main:one", "agent:main:two"]);

    await renderSettled(rows, { ...props, selectedKeys: new Set(["agent:main:two"]) });
    expect(text(".sessions-selection__count")).toBe("1 selected");
    getButton(".sessions-selection__delete")?.click();
    expect(props.onDeleteSelected).toHaveBeenCalledOnce();
    getButton(".sessions-selection__archive")?.click();
    expect(props.onArchiveSelected).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(query(".sessions-selection__count")).toBeNull());

    getButton(".sessions-select")?.click();
    flush();
    const escape = escapeKey();
    document.dispatchEvent(escape);
    flush();
    expect(escape.defaultPrevented).toBe(true);
    expect(props.onDeselectAll).toHaveBeenCalled();
    expect(query(".sessions-selection__count")).toBeNull();
    expect(query(".sessions-search")).not.toBeNull();
  });

  it("filters by group and person and counts active filters on the trigger", async () => {
    const onFiltersChange = vi.fn();
    const filters = {
      activeMinutes: "",
      limit: "50",
      includeGlobal: true,
      includeUnknown: false,
      groupFilter: null,
      ownerFilter: null,
    };
    await renderSettled([], {
      ...filters,
      categoryCatalog: ["Research", "Release"],
      ownerOptions: [{ type: "human", id: "profile-ada", label: "Ada" }],
      onFiltersChange,
    });
    const trigger = expectDefined(getButton(".sessions-filter-popover__trigger"), "filters");
    expect(trigger.textContent?.trim()).toBe("Filters");
    const [group, person] = [...queryAll<HTMLSelectElement>("#sessions-filter-popover select")];
    expect([...group!.options].map((option) => option.textContent)).toEqual([
      "All groups",
      "Research",
      "Release",
    ]);
    choose(group!, "Research");
    expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, groupFilter: "Research" });
    choose(person!, "profile-ada");
    expect(onFiltersChange).toHaveBeenLastCalledWith({ ...filters, ownerFilter: "profile-ada" });

    await renderSettled([], {
      ...filters,
      groupFilter: "Research",
      ownerFilter: "profile-ada",
      ownerOptions: [{ type: "human", id: "profile-ada", label: "Ada" }],
    });
    expect(text(".sessions-filter-popover__count")).toBe("2");
    expect(trigger.getAttribute("aria-label")).toBe("Filters, 2 active");
    expect(query(".sessions-empty")?.textContent).toContain("No sessions match your filters.");
  });

  it("moves sessions between groups by dropping on a group", async () => {
    const category = "__new-group__";
    const onAssignCategory = vi.fn();
    await renderSettled(
      [
        { key: "agent:main:discord:channel:1", kind: "group", updatedAt: 2 },
        createRow("agent:main:main", { updatedAt: 1, category }),
      ],
      { groupBy: "category", categoryCatalog: [category], onAssignCategory },
    );
    expectTexts(".session-list__heading", [category, "Ungrouped"]);
    const group = expectDefined(query(".session-list__group"), "group");
    dropOn(group, ["text/plain"], { "text/plain": "not-a-session" });
    expect(onAssignCategory).not.toHaveBeenCalled();
    dropOn(group, ["application/x-openclaw-session-key"], {
      "application/x-openclaw-session-key": "agent:main:discord:channel:1",
    });
    expect(onAssignCategory).toHaveBeenCalledWith("agent:main:discord:channel:1", category);
  });

  it("ignores group drops without group write access", async () => {
    const onAssignCategory = vi.fn();
    await renderSettled([createRow("agent:main:main", { updatedAt: 1, category: "Research" })], {
      groupBy: "category",
      categoryCatalog: ["Research"],
      groupWriteDisabledReason: "Operator write access is required.",
      onAssignCategory,
    });
    expect(attr(".session-row", "draggable")).toBe("true");
    dropOn(query(".session-list__group"), ["application/x-openclaw-session-key"], {
      "application/x-openclaw-session-key": "agent:main:main",
    });
    expect(onAssignCategory).not.toHaveBeenCalled();
  });
});

const render = (props: Partial<ReturnType<typeof buildProps>>) => renderView([], props);
const unavailable = "Reconnect to search messages.";
const transcriptTrigger = () =>
  container.querySelector<HTMLButtonElement>(".sessions-transcript-search__trigger");

describe("sessions transcript search view", () => {
  it.each([{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }])(
    "keeps transcript search open while Escape belongs to composition or a modified shortcut (%j)",
    async (options) => {
      document.body.append(container);
      render({ transcriptSearchQuery: "keep query" });
      transcriptTrigger()!.click();
      await Promise.resolve();
      const input = container.querySelector<HTMLInputElement>(
        ".sessions-transcript-search__input input",
      )!;
      input.focus();
      const event = escapeKey(options);
      input.dispatchEvent(event);
      await Promise.resolve();
      expect(container.contains(input)).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(event.defaultPrevented).toBe(false);
    },
  );
  it.each([true, false])(
    "keeps transcript submission separate from roster filtering (available=%s)",
    async (available) => {
      const onTranscriptSearchChange = vi.fn();
      const onTranscriptSearch = vi.fn();
      render({
        searchQuery: "agent label",
        transcriptSearchAvailable: available,
        transcriptSearchQuery: available ? "  exact phrase  " : "hidden",
        onTranscriptSearchChange,
        onTranscriptSearch,
      });
      await Promise.resolve();
      const rosterFilter = getInput(".sessions-search__input");
      const trigger = transcriptTrigger();
      expect(rosterFilter?.value).toBe("agent label");
      expect(rosterFilter?.getAttribute("aria-label")).toBe("Search sessions…");
      expect(trigger?.previousElementSibling).toBeNull();
      expect(trigger?.closest(".sessions-controls")).not.toBeNull();
      expect(trigger?.getAttribute("aria-label")).toBe(available ? "Search chats" : unavailable);
      expect(trigger?.disabled).toBe(!available);
      expect(container.querySelector(".sessions-transcript-search__input input")).toBeNull();
      if (available) {
        trigger!.click();
        await Promise.resolve();
        const transcriptInput = container.querySelector<HTMLInputElement>(
          '.sessions-transcript-search__input input[type="search"]',
        );
        expect(transcriptInput?.value).toBe("  exact phrase  ");
        transcriptInput!.value = "different words";
        transcriptInput!.dispatchEvent(new Event("input", { bubbles: true }));
        expect(onTranscriptSearchChange).toHaveBeenCalledWith("different words");
        expect(onTranscriptSearch).not.toHaveBeenCalled();
        container
          .querySelector(".sessions-transcript-search__form")
          ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      } else {
        render({ transcriptSearchAvailable: true });
        await Promise.resolve();
        expect(transcriptTrigger()?.disabled).toBe(false);
      }
      expect(onTranscriptSearch).toHaveBeenCalledTimes(available ? 1 : 0);
    },
  );
});

describe("sessions view at phone width", () => {
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (media) =>
        ({
          matches: media === "(max-width: 640px)",
          media,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("searches from the full-width field and sorts from the filter sheet", async () => {
    const onSearchChange = vi.fn();
    const onSortChange = vi.fn();
    document.body.append(container);
    await renderSettled([createRow("agent:main:alpha", { label: "Alpha", updatedAt: 1 })], {
      onSearchChange,
      onSortChange,
    });
    flush();
    expect(titles()).toEqual(["Alpha"]);
    const search = getInput(".sessions-search__input");
    search!.value = "alp";
    search!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onSearchChange).toHaveBeenCalledWith("alp");

    const trigger = getButton(".sessions-filter-popover__trigger");
    expect(trigger?.textContent).not.toContain("Filters");
    trigger?.click();
    flush();
    const sort = expectDefined(
      container.querySelector<HTMLSelectElement>("#sessions-filter-sort"),
      "sort",
    );
    choose(sort, "key");
    expect(onSortChange).toHaveBeenLastCalledWith("key", "desc");
    getButton(".sessions-filter-popover__direction")?.click();
    expect(onSortChange).toHaveBeenLastCalledWith("updated", "asc");
    expect(text("#sessions-filter-popover .oc-sheet__title")).toBe("Filters");
  });
});
