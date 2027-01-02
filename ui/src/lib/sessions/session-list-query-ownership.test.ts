import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import type { SessionListSnapshot } from "./session-capability.ts";
import { sessionRow } from "./session-fixtures.test-support.ts";
import {
  canApplySessionListSnapshot,
  sessionListEventMatcher,
  sessionListReadNeedsEventRefresh,
} from "./session-list-query.ts";
import { rosterReadFixture } from "./session-roster-refresh.test-support.ts";

const row = (key: string, extra: Partial<GatewaySessionRow> = {}) =>
  sessionRow(`agent:main:${key}`, { sessionId: `${key}-session`, ...extra });
it("refreshes Snoozed membership when an off-page session wakes", () => {
  const held = row("held", { updatedAt: 20, snoozedUntil: 100 });
  const waking = row("waking", { updatedAt: 10, snoozedUntil: 0 });
  expect(
    canApplySessionListSnapshot(
      { ...sessionsResult([held], 30), hasMore: true, nextOffset: 1, totalCount: 2 },
      { reason: "patch", sessionKey: waking.key, session: waking, ancestorSessions: [] },
      { archivedFilter: "snoozed", limit: 1 },
    ),
  ).toBe(false);
});

it("refreshes an archived list for a side chat archived on its own", () => {
  const applies = (archived: boolean, excludeSideChats = true) => {
    const mainChat = row("held", { updatedAt: 20 });
    const sideChat = row("side", {
      createdSurface: "side-chat",
      parentSessionKey: mainChat.key,
      updatedAt: 30,
      archived,
    });
    return canApplySessionListSnapshot(
      sessionsResult([mainChat]),
      { session: sideChat, ancestorSessions: [mainChat] },
      { archivedFilter: "all", excludeSideChats },
    );
  };
  expect(applies(false)).toBe(true);
  expect(applies(false, false)).toBe(false);
  expect(applies(true)).toBe(false);
});

it("reuses held keys, parent links and ranking for off-window receipts", () => {
  let reads = 0;
  const held = Array.from({ length: 200 }, (_, index) => ({
    ...row(`held-${index}`),
    get updatedAt() {
      reads++;
      return 300 - index;
    },
    get childSessions() {
      reads++;
      return index === 12 ? ["agent:main:linked"] : undefined;
    },
  }));
  const result = { ...sessionsResult(held), hasMore: true, nextOffset: 200 };
  const accepts = (key: string, updatedAt: number) =>
    canApplySessionListSnapshot(
      result,
      { session: row(key, { updatedAt }), ancestorSessions: [] },
      {},
    );
  expect(accepts("older", 5)).toBe(true);
  reads = 0;
  expect(accepts("another", 10)).toBe(true);
  expect(accepts("linked", 10)).toBe(false);
  expect(accepts("newer", 110)).toBe(false);
  expect(reads).toBeLessThan(10);
});

it("stops ranking a session once it is inside the shared window", () => {
  let pinReads = 0;
  const pinned = {
    ...row("pinned"),
    get pinned() {
      pinReads += 1;
      return true;
    },
  };
  const needsRefresh = (before: number, after: number) => {
    const target = row("b", { updatedAt: before });
    const rows = [target, row("a", { updatedAt: 20 }), row("c", { updatedAt: 20 }), pinned];
    return sessionListReadNeedsEventRefresh(
      sessionsResult([target]),
      { ...sessionsResult(rows), nextOffset: 3, hasMore: true },
      sessionsResult([{ ...target, updatedAt: after }]),
      1,
      {},
      () => 2,
    );
  };
  expect(needsRefresh(30, 40)).toBe(false);
  expect(pinReads).toBe(0);
  expect(needsRefresh(10, 19)).toBe(false);
  expect(needsRefresh(10, 20)).toBe(true);
  expect(needsRefresh(20, 30)).toBe(false);
});

it("reads the primary snapshot once per list check and rechecks later events", () => {
  const held = row("held", { updatedAt: 2 });
  const result = sessionsResult([held]);
  let reads = 0;
  let updatedAt = 3;
  const payload = {
    session: {
      ...held,
      get updatedAt() {
        reads += 1;
        return updatedAt;
      },
    },
    ancestorSessions: [],
  };
  expect(canApplySessionListSnapshot(null, payload, {})).toBe(false);
  expect(canApplySessionListSnapshot(null, payload, { unreadAgentsOnly: true })).toBe(false);
  expect(reads).toBe(0);
  expect(canApplySessionListSnapshot(result, payload, {})).toBe(true);
  expect(reads).toBe(1);
  const missing = { ...payload, ancestorSessions: [row("missing")] };
  expect(canApplySessionListSnapshot(result, missing, {})).toBe(false);
  updatedAt = 1;
  expect(canApplySessionListSnapshot(result, payload, {})).toBe(false);
});

it("shares ancestor parses only within a single list check", () => {
  const child = row("child");
  const parent = row("parent", { childSessions: [child.key] });
  const root = row("root", { childSessions: [parent.key] });
  const result = sessionsResult([child, parent, root]);
  const reads: string[] = [];
  let rootTime = 2;
  const incoming = (held: GatewaySessionRow) => ({
    ...held,
    get updatedAt() {
      reads.push(held.key);
      return held === root ? rootTime : 2;
    },
  });
  const payload = {
    session: incoming(child),
    ancestorSessions: [incoming(parent), incoming(root)],
  };
  expect(canApplySessionListSnapshot(result, payload, {})).toBe(true);
  expect(reads).toEqual([child.key, parent.key, root.key]);
  expect(canApplySessionListSnapshot(result, { ...payload, ancestorSessions: [parent] }, {})).toBe(
    false,
  );
  rootTime = 0;
  expect(canApplySessionListSnapshot(result, payload, {})).toBe(false);
  reads.length = 0;
  expect(canApplySessionListSnapshot(result, payload, { spawnedBy: child.key })).toBe(false);
  expect(reads).toEqual([child.key]);
});

it("checks complete child membership in one pass on a parent update", () => {
  const parent = row("parent", { childOwnerSessionKeys: [] });
  const held = [row("main"), row("matrix:channel:!Room:example.org"), row("subagent:worker")];
  const result = { ...sessionsResult(held), hasMore: false };
  const canApply = (childSessions: unknown[]) =>
    canApplySessionListSnapshot(
      result,
      { session: { ...parent, childSessions }, ancestorSessions: [] },
      { spawnedBy: parent.key },
    );
  const first = held[2]!.key;
  const keys = [first, "Agent:Main:Matrix:Channel:!Room:example.org", " MAIN "];
  let reads = 0;
  Object.defineProperty(keys, 0, {
    get() {
      reads += 1;
      return first;
    },
  });
  expect(canApply(keys)).toBe(true);
  expect(reads).toBe(1);
  expect(canApply([first, first, "main"])).toBe(false);
  expect(canApply([first, "agent:main:matrix:channel:!room:example.org", "main"])).toBe(false);
  expect(canApply([first, null, "main"])).toBe(false);
  expect(canApply([first, keys[1], " "])).toBe(false);
  expect(canApply([...keys, "main"])).toBe(false);
});

it("separates global requester windows from worker filters and rechecks cross-agent events", async () => {
  const base = { spawnedBy: "global", subagentView: "working", limit: 5 } as const;
  const requester = { ...base, subagentRequesterAgentId: "research" };
  const local = { ...base, agentId: "research" };
  const worker = { ...base, agentId: "worker" };
  const delegated = sessionRow("agent:worker:subagent:review", {
    agentId: "worker",
    spawnedBy: "global",
    childOwnerSessionKeys: ["global"],
  });
  const other = sessionRow("agent:worker:subagent:other", {
    agentId: "worker",
    spawnedBy: "global",
  });
  const { sessions, watch, listRows, request } = rosterReadFixture((params) => {
    const rows =
      params.agentId === "worker"
        ? [other, delegated]
        : params.subagentRequesterAgentId === "research"
          ? [delegated]
          : [];
    return { ...sessionsResult(rows), hasMore: false, totalCount: rows.length };
  });
  for (const query of [local, worker, requester]) {
    watch(query);
    await sessions.refreshList(query);
  }
  expect(request).toHaveBeenCalledTimes(3);
  expect(listRows(local)).toEqual([]);
  expect(listRows(worker)).toEqual([other, delegated]);
  expect(listRows(requester)).toEqual([delegated]);
  const event = {
    reason: "run-end",
    sessionKey: delegated.key,
    session: delegated,
    ancestorSessions: [],
  };
  const matches = sessionListEventMatcher(event);
  expect(matches(local)).toBe(false);
  expect(matches(worker)).toBe(true);
  expect(matches(requester)).toBe(true);
  expect(canApplySessionListSnapshot(sessionsResult([delegated]), event, requester)).toBe(false);
});

it("skips certified unrelated child changes while revalidating working and finished membership", () => {
  const parent = "agent:main:parent";
  const held = row("subagent:held", { childOwnerSessionKeys: [parent], updatedAt: 12 });
  const window = { ...sessionsResult([held], 20), hasMore: true, nextOffset: 1, totalCount: 22 };
  const incoming = row("subagent:outside", { updatedAt: 23 });
  const event = (owners: string[]) => ({
    reason: "run-end",
    sessionKey: incoming.key,
    session: { ...incoming, childOwnerSessionKeys: owners },
    ancestorSessions: [],
  });
  for (const subagentView of ["working", "finished"] as const) {
    const query = { spawnedBy: parent, subagentView, limit: 1 };
    const anotherParent = "agent:main:other";
    const prior = { ...incoming, childOwnerSessionKeys: [anotherParent] };
    expect(
      canApplySessionListSnapshot(window, event([anotherParent]), query, "updatedAt", (key) =>
        key === prior.key ? prior : undefined,
      ),
    ).toBe(true);
    expect(canApplySessionListSnapshot(window, event([parent]), query)).toBe(false);
    expect(
      canApplySessionListSnapshot(window, { ...event([]), ancestorSessions: undefined }, query),
    ).toBe(false);
  }
});

it.each(["archive", "move"] as const)(
  "refreshes a partial child window when an off-page member can leave on %s",
  (change) => {
    const parent = row("parent");
    const other = "agent:main:other-parent";
    const held = Array.from({ length: 10 }, (_, i) =>
      row(`subagent:held-${i}`, { spawnedBy: parent.key, childOwnerSessionKeys: [parent.key] }),
    );
    const offPage = row("subagent:off-page", {
      spawnedBy: parent.key,
      childOwnerSessionKeys: [parent.key],
      status: "done",
      archived: false,
    });
    const next =
      change === "archive"
        ? { ...offPage, archived: true }
        : { ...offPage, spawnedBy: other, childOwnerSessionKeys: [other] };
    const event = {
      reason: "patch",
      sessionKey: offPage.key,
      session: next,
      ancestorSessions: [{ ...parent, childSessions: held.map((r) => r.key) }],
    };
    const query = { spawnedBy: parent.key, subagentView: "finished" as const, limit: 10 };
    const result = { ...sessionsResult(held), hasMore: true, nextOffset: 10, totalCount: 11 };
    expect(
      canApplySessionListSnapshot(result, event, query, "updatedAt", (key) =>
        key === offPage.key ? offPage : undefined,
      ),
    ).toBe(false);
    expect(canApplySessionListSnapshot(result, event, query)).toBe(false);
  },
);

it.each([
  [200, 60, true],
  [200, 59, false],
  [2, 2, true],
  [2, 1, false],
] as const)(
  "excludes owned ancestors only behind a full prefix (limit=%i, owned=%i)",
  (limit, owned, expected) => {
    const actor = (id: string) =>
      ({ type: "human", id, identity: { type: "profile", id } }) as const;
    const rows = Array.from({ length: limit }, (_, index) =>
      row(`child-${index}`, {
        sessionId: `child-${index}`,
        updatedAt: 1_000 - index,
        owner: { actor: actor(index < owned ? "viewer" : "other") },
        parentSessionKey: "agent:main:main",
      }),
    );
    const parent = row("main", { sessionId: "parent", owner: { actor: actor("viewer") } });
    const canApply = (ancestor: GatewaySessionRow) =>
      canApplySessionListSnapshot(
        { ...sessionsResult(rows, 2_000), hasMore: true, nextOffset: limit },
        {
          reason: "patch",
          session: { ...rows[0], updatedAt: 2_001 },
          ancestorSessions: [ancestor],
        },
        { agentId: "main", limit, ownerFirst: true },
        "updatedAt",
        undefined,
        "viewer",
      );
    expect(canApply(parent)).toBe(expected);
    expect(canApply({ ...parent, updatedAt: 2_002 })).toBe(false);
  },
);

it.each([
  ["unfiltered", "system:maintenance", {}],
  ["excludeSubagents", "subagent:worker", { excludeSubagents: true }],
  ["excludeCron", "cron:scheduled", { excludeCron: true }],
  ["excludeSystem", "system:maintenance", { excludeSystem: true }],
  ["dock-inclusive", "board-agent", { excludeDock: false }],
  ["title-only", "metadata-only", { search: "needle", searchTitlesOnly: true }],
  ["snoozed", "awake", { archivedFilter: "snoozed" }],
] as const)("keeps list and subscription membership scoped for %s", async (name, key, filter) => {
  const ordinary = row("ordinary", {
    agentId: "main",
    ...(name === "snoozed" ? { snoozedUntil: Date.now() + 60_000 } : {}),
  });
  const dock = name === "dock-inclusive";
  const excluded = row(key, { isDock: dock });
  const primary = name === "unfiltered";
  let primaryRows = dock ? [ordinary] : [ordinary, excluded];
  const expectedRows = primary ? primaryRows : dock ? [ordinary, excluded] : [ordinary];
  let issued = 0;
  const wireFilter = name === "snoozed" ? { snoozedOnly: true } : filter;
  const read = (params?: unknown) => {
    const scoped = Object.entries(wireFilter).every(
      ([field, value]) => asOptionalRecord(params)?.[field] === value,
    );
    return sessionsResult(!primary && scoped ? expectedRows : primaryRows, ++issued);
  };
  const query = { agentId: "main", ...filter };
  const { sessions, watch } = rosterReadFixture(read);
  const updates = vi.fn<(snapshot: SessionListSnapshot) => void>();
  watch(sessions.subscribeList(query, updates));
  const refresh = () => sessions.refresh({ agentId: "main", force: true });
  const tracked = dock ? ordinary : excluded;
  const descriptor = sessions.observeRow({ key: tracked.key, agentId: "main" }, () => {});
  onTestFinished(() => descriptor.dispose());
  await refresh();
  const primaryBefore = sessions.state.result;
  const heldDescriptor = descriptor.row;
  expect(heldDescriptor).toMatchObject(tracked);
  expect(primaryBefore?.sessions).toEqual(primaryRows);
  updates.mockClear();

  const result = await sessions.list(query);
  expect(result?.sessions).toEqual(expectedRows);
  expect(sessions.state.result).toBe(primaryBefore);
  expect(updates).not.toHaveBeenCalled();

  await sessions.refreshList({ ...query, force: true });
  expect(updates.mock.calls.at(-1)?.[0].result?.sessions).toEqual(expectedRows);
  const queryWindow = sessions.listSnapshot(query).result;
  expect(queryWindow?.sessions).toEqual(expectedRows);
  expect(descriptor.isCurrent()).toBe(true);
  expect(descriptor.row).toBe(heldDescriptor);
  expect(sessions.state.result).toBe(primary ? queryWindow : primaryBefore);

  updates.mockClear();
  primaryRows = [...primaryRows, row("later", { agentId: "main" })];
  await refresh();
  expect(sessions.state.result?.sessions).toEqual(primaryRows);
  expect(sessions.listSnapshot(query).result).toBe(primary ? sessions.state.result : queryWindow);
  if (primary) {
    expect(updates.mock.calls.at(-1)?.[0].result).toBe(sessions.state.result);
  } else {
    expect(updates).not.toHaveBeenCalled();
    expect(sessions.listSnapshot(query).result?.sessions).toEqual(expectedRows);
  }
});

it("replaces the retained filtered window when a remote personal pin enters or leaves it", async () => {
  vi.useFakeTimers();
  const query = { source: "sessions-page", agentId: "main", search: "review", limit: 2 } as const;
  const recent = ["newest", "second", "third", "fourth", "oldest"].map((name, i) =>
    row(name, { label: `Review ${name}`, updatedAt: 10 - i }),
  );
  const outside = recent[4]!;
  let pinned = false;
  const windowReads: number[] = [];
  const { sessions, watch, listRows, emitEvent } = rosterReadFixture((params) => {
    if (params.agentId !== query.agentId || params.search !== query.search) {
      return sessionsResult([row("unfiltered-only")]);
    }
    const offset = params.offset ?? 0;
    const limit = params.limit!;
    windowReads.push(limit);
    const ordered = pinned ? [{ ...outside, pinned: true }, ...recent.slice(0, 4)] : recent;
    return {
      ...sessionsResult(ordered.slice(offset, offset + limit)),
      totalCount: 5,
      hasMore: offset + limit < 5,
      nextOffset: offset + limit < 5 ? offset + limit : null,
    };
  }, "viewer-alias");
  const notify = (key: string) =>
    emitEvent(gatewayEventFrame("users.prefs.changed", { profileId: "viewer", keys: [key] }));
  watch(query);
  await sessions.refreshList(query);
  await sessions.refreshList({ ...query, append: true, offset: 2 });
  const initial = recent.slice(0, 4);
  expect(listRows(query)).toEqual(initial);

  notify("ui.theme");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(windowReads).toEqual([2, 2]);
  pinned = true;
  notify("ui.railShortcuts");
  notify("ui.railShortcuts");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listRows(query)).toEqual([{ ...outside, pinned: true }, ...initial.slice(0, 3)]);
  pinned = false;
  notify("ui.railShortcuts");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listRows(query)).toEqual(initial);
  expect(windowReads).toEqual([2, 2, 4, 4]);
});

it.each([
  ["sidebar", {}],
  ["sessions-page", { search: "review" }],
] as const)(
  "admits an off-window pin on the %s Gateway deadline without an event",
  async (source, filter) => {
    vi.useFakeTimers();
    const query = { source, agentId: "main", limit: 2, ...filter };
    const saved = row("saved", { pinned: true });
    const active = row("recent");
    const returning = row("old-review", { pinned: true });
    const reads: number[] = [];
    const { sessions, watch, listRows } = rosterReadFixture((params) => {
      if (
        params.agentId !== query.agentId ||
        params.search !== ("search" in filter ? filter.search : undefined)
      ) {
        return sessionsResult([]);
      }
      reads.push(params.limit!);
      const now = 10_000 + Math.floor(performance.now());
      return {
        ...sessionsResult(now > 10_100 ? [saved, returning] : [saved, active], now),
        hasMore: true,
        totalCount: 3,
        ...(now <= 10_100 ? { activityExpiresAt: 10_100 } : {}),
      };
    });
    watch(query);
    await sessions.refreshList(query);
    expect(listRows(query)).toEqual([saved, active]);
    await vi.advanceTimersByTimeAsync(100);
    expect(reads).toEqual([2]);
    await vi.advanceTimersByTimeAsync(2);
    expect(listRows(query)).toEqual([saved, returning]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toEqual([2, 2]);
  },
);

it("does not wake an unmounted query or reuse a retired primary deadline after a failed switch", async () => {
  vi.useFakeTimers();
  const { sessions, watch, request } = rosterReadFixture((params) => {
    if (params.agentId === "other") {
      throw new Error("New roster unavailable");
    }
    return { ...sessionsResult([row("held")], 1), hasMore: true, activityExpiresAt: 500 };
  });
  const primary = { agentId: "main" };
  const filtered = { ...primary, search: "review" };
  const stop = watch(filtered);
  await sessions.refreshList(primary);
  await sessions.refreshList(filtered);
  stop();
  await sessions.refreshList({ agentId: "other" });
  expect(sessions.state.error).toContain("New roster unavailable");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([
  ["main", "done", "running", undefined, "start"],
  ["main", "queued", "running", "run-capacity", undefined],
  ["main", "running", "queued", "run-capacity", undefined],
  ["main", "running", "done", "agent.input.settled", undefined],
  ["main", "running", "done", undefined, "end"],
  ["main", "running", "failed", undefined, "error"],
  ["research", "done", "running", "agent.run.started", undefined],
  ["research", "running", "done", "subagent-status", undefined],
] as const)(
  "revalidates the owner running total on %s child %s → %s (reason=%s, phase=%s)",
  (agentId, before, after, reason, phase) => {
    const parent = row("parent", {
      label: "Work",
      hasActiveRun: false,
      hasActiveSubagentRun: true,
      status: "done",
      updatedAt: 20,
    });
    const previous = row("subagent:worker", {
      key: `agent:${agentId}:subagent:worker`,
      agentId,
      label: "Worker",
      hasActiveRun: before === "running",
      subagentRunState: before === "done" ? "paused" : "active",
      status: before,
      parentSessionKey: parent.key,
      childOwnerSessionKeys: [parent.key],
      updatedAt: 20,
    });
    const next: GatewaySessionRow = {
      ...previous,
      hasActiveRun: after === "running",
      activeRunIds: after === "running" ? ["running"] : [],
      status: after,
      subagentRunState: after === "done" ? "paused" : after === "failed" ? undefined : "active",
      updatedAt: 21,
    };
    const query = {
      agentId: "main",
      includeOwnerSessionCounts: true,
      limit: 1,
      includeDerivedTitles: false,
      includeLastMessage: false,
      includeGlobal: false,
      includeUnknown: false,
      excludeSubagents: true,
      excludeCron: true,
      excludeSystem: true,
      excludeDock: true,
    };
    const result = {
      ...sessionsResult([parent]),
      ownerSessionCounts: [{ profileId: "owner", open: 1, running: before === "running" ? 1 : 0 }],
    };
    const event = {
      sessionKey: previous.key,
      agentId,
      reason,
      phase,
      session: next,
      ancestorSessions: [{ ...parent, updatedAt: 21 }],
    };
    expect(sessionListEventMatcher(event)(query, result)).toBe(true);
    expect(sessionListEventMatcher({ ...event, ancestorSessions: [] })(query, result)).toBe(
      agentId === "main",
    );
    const incomplete = { ...event, ancestorSessions: undefined };
    const matchesIncomplete = sessionListEventMatcher(incomplete);
    expect(matchesIncomplete(query, result)).toBe(true);
    expect(matchesIncomplete({ ...query, includeOwnerSessionCounts: false }, result)).toBe(
      agentId === "main",
    );
    expect(
      sessionListEventMatcher({ ...incomplete, reason: "patch", phase: undefined })(query, result),
    ).toBe(agentId === "main");
    expect(canApplySessionListSnapshot(result, incomplete, query)).toBe(false);
    expect(canApplySessionListSnapshot(result, event, query)).toBe(false);
    expect(
      canApplySessionListSnapshot(result, event, query, "updatedAt", (key) =>
        key === previous.key ? previous : undefined,
      ),
    ).toBe(false);
    expect(
      canApplySessionListSnapshot(result, event, query, "updatedAt", (key) =>
        key === next.key ? next : undefined,
      ),
    ).toBe(false);
    expect(
      canApplySessionListSnapshot(
        result,
        { ...event, reason: "patch", phase: undefined },
        query,
        "updatedAt",
        (key) => (key === next.key ? next : undefined),
      ),
    ).toBe(true);
  },
);

it("refreshes the owner count when only the child's registration changes from active to paused", () => {
  const parent = row("parent", { label: "Work", updatedAt: 20 });
  const worker = row("subagent:worker", {
    label: "Worker",
    parentSessionKey: parent.key,
    childOwnerSessionKeys: [parent.key],
    status: "done",
    subagentRunState: "active",
    updatedAt: 20,
  });
  const event = {
    session: { ...worker, subagentRunState: "paused", updatedAt: 21 },
    ancestorSessions: [parent],
    reason: "patch",
  };
  expect(
    canApplySessionListSnapshot(
      sessionsResult([parent]),
      event,
      { includeOwnerSessionCounts: true, excludeSubagents: true },
      "updatedAt",
      (key) => (key === worker.key ? worker : undefined),
    ),
  ).toBe(false);
});

it("refreshes a cross-agent owner's count on worker promotion when the gateway omits ancestry", () => {
  const requester = row("dashboard:requester", { agentId: "main" });
  const worker = sessionRow("agent:research:dashboard:worker", {
    agentId: "research",
    sidebarRoot: true,
    hasActiveRun: true,
    spawnedBy: requester.key,
    controlOwnerSessionKey: "agent:research:missing-controller",
  });
  const event = { reason: "patch", agentId: worker.agentId, session: worker };
  const query = { agentId: "main", includeOwnerSessionCounts: true };
  const result = sessionsResult([requester]);
  const matches = sessionListEventMatcher(event);
  expect(matches(query, result)).toBe(true);
  expect(canApplySessionListSnapshot(result, event, query)).toBe(false);
  expect(matches({ agentId: "main" }, result)).toBe(false);
  expect(sessionListEventMatcher({ ...event, ancestorSessions: [] })(query, result)).toBe(false);
  expect(sessionListEventMatcher({ ...event, reason: "title" })(query, result)).toBe(false);
  expect(
    sessionListEventMatcher({ ...event, session: { ...worker, sidebarRoot: false } })(
      query,
      result,
    ),
  ).toBe(true);
  const unrelated = sessionRow("agent:research:dashboard:ordinary", { sidebarRoot: false });
  expect(sessionListEventMatcher({ ...event, session: unrelated })(query, result)).toBe(false);
});

it("refreshes only the destination sidebar window when an independent chat moves in", () => {
  const parent = row("parent"),
    moved = row("incoming", { sidebarParentKey: parent.key, childOwnerSessionKeys: [] });
  const event = { reason: "patch", sessionKey: moved.key, session: moved, ancestorSessions: [] };
  const result = { ...sessionsResult([row("held")]), hasMore: false, totalCount: 1 };
  const match = sessionListEventMatcher(event);
  const query = { spawnedBy: parent.key };
  const sidebar = { ...query, source: "sidebar" as const };
  expect(match(query, result)).toBe(false);
  expect(match(sidebar, result)).toBe(true);
  expect(canApplySessionListSnapshot(result, event, sidebar)).toBe(false);
});

it("refreshes a held placement parent omitted from a worker completion", () => {
  const parent = row("dashboard:parent", { hasActiveSubagentRun: true }),
    chat = row("dashboard:chat", { sidebarParentKey: parent.key, hasActiveSubagentRun: true }),
    worker = row("subagent:worker", { spawnedBy: chat.key });
  const result = { ...sessionsResult([parent, chat]), hasMore: false, totalCount: 2 };
  const event = {
    reason: "patch",
    sessionKey: worker.key,
    session: worker,
    ancestorSessions: [{ ...chat, hasActiveSubagentRun: false }],
  };
  expect(canApplySessionListSnapshot(result, event, { excludeSubagents: true })).toBe(false);
});
