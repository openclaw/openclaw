// @vitest-environment node
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "./session-capability.test-support.ts";

const parentKey = "agent:main:parent";
const childQuery = { spawnedBy: parentKey };
const activeRun = { status: "running" as const, hasActiveRun: true, activeRunIds: ["new-run"] };
function childRow(sessionId: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return {
    key: "agent:main:subagent:child",
    sessionId,
    kind: "direct",
    spawnedBy: parentKey,
    snapshotAt: 100,
    hasActiveRun: false,
    ...fields,
  };
}
function setup(request: Parameters<typeof createTestGatewayClient>[0]) {
  const harness = createGatewayHarness(createTestGatewayClient(request));
  return { ...harness, sessions: createTestSessionCapability(harness.gateway) };
}

const background: GatewaySessionRow = {
  key: "agent:main:background",
  sessionId: "background-session",
  kind: "direct",
  updatedAt: 10,
  snapshotAt: 100,
  status: "done",
  hasActiveRun: false,
  activeRunIds: [],
};

function emitRuntime(harness: ReturnType<typeof createGatewayHarness>, session: GatewaySessionRow) {
  harness.emitEvent(
    gatewayEventFrame("sessions.changed", {
      agentId: "main",
      reason: "run-capacity",
      session,
      ancestorSessions: [],
      ts: session.snapshotAt,
    }),
  );
}

it("orders runtime events and cached list pages by their sampling clock", async () => {
  const running = { ...background, ...activeRun, snapshotAt: 200 };
  let page = sessionsResult([background], 100);
  const harness = setup(async () => structuredClone(page));
  const { sessions } = harness;
  await sessions.refresh({ agentId: "main", force: true });
  const completed = { ...background, snapshotAt: 300 };
  const settled = { ...background, snapshotAt: 500 };
  const steps: Array<["event" | "list", GatewaySessionRow, GatewaySessionRow?]> = [
    ["event", running, running],
    ["list", background, running],
    ["list", completed, completed],
    ["event", running, completed],
    ["list", { ...running, snapshotAt: 400 }],
    ["event", settled, settled],
  ];
  for (const [source, sample, expected] of steps) {
    if (source === "list") {
      page = sessionsResult([sample], sample.snapshotAt ?? 0);
      await sessions.refresh({ agentId: "main", force: true });
    } else {
      emitRuntime(harness, sample);
    }
    if (expected) {
      expect(sessions.state.result?.sessions[0]).toMatchObject(expected);
    }
  }
});

it("keeps fresh child facts when a later root request returns an older cached page", async () => {
  const parent: GatewaySessionRow = {
    key: parentKey,
    sessionId: "parent-session",
    kind: "direct",
    childSessions: ["agent:main:subagent:child"],
  };
  const child = childRow("child-session", { updatedAt: 10, status: "done", activeRunIds: [] });
  const freshChild = { ...child, ...activeRun, snapshotAt: 200 };
  let root = sessionsResult([parent, child], 100);
  const children = sessionsResult([freshChild], 200);
  const { sessions } = setup(async (method, params) => {
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    expect(method).toBe("sessions.list");
    return structuredClone(isRecord(params) && params.spawnedBy ? children : root);
  });
  const query = { ...childQuery, limit: 100 };
  await sessions.refresh({ agentId: "main", force: true });
  const primaryRevision = sessions.canonicalListRevision;
  const published: Array<[string | undefined, string | undefined]> = [];
  const capturePublication = () =>
    published.push([
      sessions.state.result?.sessions.find((row) => row.key === child.key)?.status,
      sessions.listSnapshot(query).result?.sessions.find((row) => row.key === child.key)?.status,
    ]);
  const stopPrimary = sessions.subscribe(capturePublication);
  const stopChildren = sessions.subscribeList(query, (snapshot) => {
    if (!snapshot.loading && snapshot.result) {
      capturePublication();
    }
  });
  await sessions.refreshList(query);
  expect(published).toEqual([
    ["running", "running"],
    ["running", "running"],
  ]);
  expect(sessions.canonicalListRevision).toBe(primaryRevision);
  expect(sessions.state.result).toMatchObject({ ts: 100, count: 2 });
  stopPrimary();
  stopChildren();
  const assertChild = (facts: Partial<GatewaySessionRow>) => {
    expect(sessions.projectRows([child])[0]).toMatchObject(facts);
    expect(sessions.state.result?.sessions.find((row) => row.key === child.key)).toMatchObject(
      facts,
    );
  };
  assertChild({ hasActiveRun: true, status: "running", activeRunIds: ["new-run"] });
  await sessions.refresh({ agentId: "main", force: true });
  assertChild({ hasActiveRun: true, status: "running", activeRunIds: ["new-run"] });

  root = sessionsResult([parent, { ...child, snapshotAt: 300, status: "done" }], 300);
  await sessions.refresh({ agentId: "main", force: true });
  assertChild({ hasActiveRun: false, status: "done" });
  await sessions.refreshList(query);
  assertChild({ hasActiveRun: false, status: "done" });
});

it.each(["removed", "replaced"] as const)(
  "does not restore a primary child %s while its managed query was pending",
  async (change) => {
    const child = childRow("old-child");
    let root = sessionsResult([child], 100);
    const pending = createDeferred<ReturnType<typeof sessionsResult>>();
    const { sessions } = setup(async (_method, params) =>
      isRecord(params) && params.spawnedBy ? pending.promise : structuredClone(root),
    );
    await sessions.refresh({ agentId: "main", force: true });
    const refresh = sessions.refreshList(childQuery);
    root = sessionsResult(
      change === "removed" ? [] : [{ ...child, sessionId: "new-child", snapshotAt: 200 }],
      200,
    );
    await sessions.refresh({ agentId: "main", force: true });
    const primary = sessions.state.result;
    pending.resolve(sessionsResult([{ ...child, snapshotAt: 300, hasActiveRun: true }], 300));
    await refresh;
    expect(sessions.state.result).toBe(primary);
  },
);

it.each(["disconnects", "replaces the client"] as const)(
  "does not publish a retired child snapshot after a primary listener %s",
  async (transition) => {
    const disconnected = transition === "disconnects";
    const child = childRow("child-session");
    const { gateway, publish, sessions } = setup(async (_method, params) =>
      isRecord(params) && params.spawnedBy
        ? sessionsResult([{ ...child, snapshotAt: 200, hasActiveRun: true }], 200)
        : sessionsResult([child], 100),
    );
    const replacementRead = createDeferred<ReturnType<typeof sessionsResult>>();
    const replacementClient = createTestGatewayClient(async () => replacementRead.promise);
    const client = gateway.snapshot.client;
    await sessions.refresh({ agentId: "main", force: true });
    sessions.subscribe((state) => {
      if (state.result?.sessions.some((row) => row.hasActiveRun)) {
        publish(!disconnected, disconnected ? client : replacementClient);
      }
    });
    const published = vi.fn();
    sessions.subscribeList(childQuery, (snapshot) => {
      if (snapshot.result && !snapshot.loading) {
        published();
      }
    });
    await sessions.refreshList(childQuery);
    if (disconnected) {
      expect(sessions.state.result).toBeNull();
    } else {
      expect(gateway.snapshot.client).toBe(replacementClient);
      expect(gateway.snapshot.phase).toBe("connected");
    }
    expect(published).not.toHaveBeenCalled();
    sessions.dispose();
    replacementRead.resolve(sessionsResult([], 300));
  },
);

const active = ["agent:main:active"];
const all = [...active, "agent:main:archived"];
const roster = {
  source: "agent-roster",
  archivedFilter: "all",
  limit: 300,
  backgroundOnly: true,
} as const;
const parent = (
  snapshotAt: number,
  childSessions?: string[],
  label?: string,
): GatewaySessionRow => ({
  ...background,
  snapshotAt,
  ...(childSessions && { childSessions }),
  ...(label && { label }),
});

async function sidebar(initial = parent(100, active)) {
  let page = initial;
  const h = setup(async () => sessionsResult([structuredClone(page)]));
  const { sessions } = h;
  const read = async (row: GatewaySessionRow, full = false) => {
    page = row;
    if (full) {
      await sessions.refreshList({ ...roster, force: true });
    } else {
      await sessions.refresh({ agentId: "main", force: true });
    }
  };
  await read(initial);
  onTestFinished(sessions.subscribeList(roster, () => {}));
  return {
    sessions,
    read,
    current: () => sessions.state.result!.sessions[0]!,
    rosterRow: () => sessions.listSnapshot(roster).result!.sessions[0]!,
    observe: () => {
      const observer = sessions.observeRow({ key: background.key, agentId: "main" }, () => {});
      onTestFinished(() => observer.dispose());
      return observer;
    },
    event: (payload: Record<string, unknown>) =>
      h.emitEvent({ type: "event", event: "sessions.changed", payload }),
    live: (row: GatewaySessionRow) => emitRuntime(h, row),
    history: (row: GatewaySessionRow) => sessions.captureReconcile()(row),
  };
}

it.each([false, true])(
  "keeps 200 Active parents stable across 300-row roster reads (clock %s)",
  async (clock) => {
    let reads = 0;
    const { sessions } = setup(async (_method, params) => {
      const full = isRecord(params) && params.archived === "all";
      reads++;
      return sessionsResult(
        Array.from({ length: full ? 300 : 200 }, (_, i) => ({
          key: `agent:${i < 200 ? "main" : "other"}:p${i}`,
          kind: "direct" as const,
          sessionId: `parent-${i}`,
          label: `Parent ${i}`,
          updatedAt: 10,
          rowMode: "sidebar" as const,
          ...(clock && { snapshotAt: reads }),
          childSessions: Array.from(
            { length: full ? 12 : 1 },
            (_child, j) => `agent:main:c${i}-${j}`,
          ),
        })),
        reads,
      );
    });
    const query = { ...roster, rowMode: "sidebar" as const };
    onTestFinished(sessions.subscribeList(query, () => {}));
    await sessions.refresh({ agentId: "main", force: true });
    const refresh = () => sessions.refreshList({ ...query, force: true });
    for (let i = 0; i < 3; i++) {
      await refresh();
    }
    const notify = vi.fn();
    onTestFinished(sessions.subscribe(notify));
    const before = reads;
    let replaced = 0;
    for (let i = 0; i < 20; i++) {
      const previous = sessions.state.result!.sessions;
      await refresh();
      const next = sessions.state.result!.sessions;
      replaced += next.filter((row, index) => row !== previous[index]).length;
      expect(next.length === 200 && next.every((row) => row.childSessions?.length === 1)).toBe(
        true,
      );
      const full = sessions.listSnapshot(query).result!.sessions;
      expect(full.length === 300 && full.every((row) => row.childSessions?.length === 12)).toBe(
        true,
      );
    }
    expect({ reads: reads - before, publications: notify.mock.calls.length, replaced }).toEqual({
      reads: 20,
      publications: 0,
      replaced: 0,
    });
  },
);

it("keeps the sidebar move sample with its own child filter in both read orders", async () => {
  const { read, current, rosterRow } = await sidebar();
  const sidebarMoves = { added: ["agent:main:archived-move"], removed: [] };
  await read({ ...parent(200, all), sidebarMoves }, true);
  expect(current().sidebarMoves).toBeUndefined();
  expect(rosterRow().sidebarMoves).toEqual(sidebarMoves);
  await read(parent(300, active));
  expect(rosterRow().sidebarMoves).toEqual(sidebarMoves);
  await read(parent(400, all), true);
  expect(rosterRow().sidebarMoves).toBeUndefined();
});

it.each([true, false])(
  "clears a hidden placement on confirmation before refresh (promotion: %s)",
  async (promote) => {
    const row = { ...background, sidebarParentHidden: true };
    const dest = "agent:main:destination";
    const { sessions } = setup(async (method) =>
      method === "sessions.patch"
        ? {
            ok: true,
            key: row.key,
            path: "",
            entry: {
              sessionId: row.sessionId,
              updatedAt: 101,
              ...(promote ? { sidebarRoot: true } : { $sidebarParentKey: dest }),
            },
          }
        : sessionsResult([row], 100),
    );
    await sessions.refresh({ agentId: "main", force: true });
    const current = () => sessions.state.result!.sessions[0]!;
    expect(current().sidebarParentHidden).toBe(true);
    await sessions.patch(row.key, promote ? { sidebarRoot: true } : { sidebarParentKey: dest }, {
      agentId: "main",
      expectedSessionId: row.sessionId,
      deferListRefresh: true,
    });
    expect(current()).toMatchObject(promote ? { sidebarRoot: true } : { sidebarParentKey: dest });
    expect(current().sidebarParentHidden).toBeUndefined();
  },
);

it.each([200, 400])(
  "keeps the Active child sample independent of a roster rename at %i",
  async (at) => {
    const { read, current, rosterRow } = await sidebar();
    await read(parent(at, all, "Renamed"), true);
    expect(current()).toMatchObject({ label: "Renamed", childSessions: active });
    expect(rosterRow().childSessions).toEqual(all);
    await read(parent(300));
    expect(current().childSessions).toBeUndefined();
    if (at > 300) {
      expect(current().label).toBe("Renamed");
    }
    expect(rosterRow().childSessions).toEqual(all);
  },
);

it("accepts live additions and clears but not archived siblings on a rename", async () => {
  const { read, live, event, current } = await sidebar();
  await read(parent(300, all), true);
  live(parent(350, all, "Live rename"));
  expect(current()).toMatchObject({ label: "Live rename", childSessions: active });
  const key = "agent:main:second";
  const added = [...active, key];
  event({
    agentId: "main",
    reason: "patch",
    session: {
      ...background,
      key,
      sessionId: "second",
      snapshotAt: 400,
      parentSessionKey: background.key,
      archived: false,
    },
    ancestorSessions: [parent(400, added)],
    ts: 400,
  });
  expect(current().childSessions).toEqual(added);
  live(parent(500));
  expect(current().childSessions).toBeUndefined();
});

it("retains an empty confirmation across an older Active read", async () => {
  const { read, live, current } = await sidebar(parent(100));
  await read(parent(300, ["agent:main:archived"]), true);
  live(parent(400));
  await read(parent(200, active));
  expect(current().childSessions).toBeUndefined();
});

it.each([false, true])(
  "retains Active through an uncertain rename (observed %s)",
  async (observed) => {
    const { sessions, observe, live, current, read } = await sidebar();
    if (observed) {
      observe();
    }
    live(parent(300, all, "Renamed"));
    expect(sessions.projectRows([current()])[0]?.childSessions).toEqual(active);
    await read(parent(200));
    expect(current().childSessions).toBeUndefined();
    expect(current().label).toBe("Renamed");
  },
);

it("keeps descriptor reads and partial renames scoped", async () => {
  const { observe, read, event, sessions, current, rosterRow } = await sidebar();
  const observer = observe();
  await read(parent(200, all), true);
  event({
    reason: "patch",
    sessionKey: background.key,
    sessionId: background.sessionId,
    label: "Partial",
    snapshotAt: 300,
  });
  expect(observer.row?.label).toBe("Partial");
  expect(sessions.projectRows([rosterRow()])[0]?.childSessions).toEqual(all);
  observer.captureReconcile()(parent(400, all, "Described"));
  expect(current()).toMatchObject({ label: "Described", childSessions: active });
});

it("does not broaden parent links when the selected child is archived", async () => {
  const key = "agent:main:active";
  const child = { ...background, key, sessionId: "selected", parentSessionKey: background.key };
  const { gateway, sessions, emitEvent } = setup(async () =>
    sessionsResult([{ ...background, childSessions: [key] }, child]),
  );
  gateway.snapshot.sessionKey = key;
  await sessions.refresh({ agentId: "main", force: true });
  emitEvent(
    gatewayEventFrame("sessions.changed", {
      reason: "patch",
      session: { ...child, archived: true, snapshotAt: 200 },
      ancestorSessions: [
        { ...background, snapshotAt: 200, childSessions: [key, "agent:main:archived"] },
      ],
    }),
  );
  expect(
    sessions.state.result?.sessions.find((row) => row.key === background.key)?.childSessions,
  ).toEqual([]);
  expect(sessions.state.result?.sessions.find((row) => row.key === key)?.archived).toBe(true);
});

it("keeps Active links and shares only fresh history titles", async () => {
  const { history, current } = await sidebar(parent(300, active, "Active"));
  history(parent(200, all, "History"));
  expect(current()).toMatchObject({ label: "Active", childSessions: active });
  history(parent(400, all, "History"));
  expect(current()).toMatchObject({ label: "History", childSessions: active });
});

it("shares new history links with All without changing Active", async () => {
  const { read, history, current, rosterRow } = await sidebar();
  await read(parent(200, all), true);
  const added = [...all, "agent:main:archived-b"];
  history(parent(300, added));
  expect(current().childSessions).toEqual(active);
  expect(rosterRow().childSessions).toEqual(added);
  history(parent(250, all));
  expect(rosterRow().childSessions).toEqual(added);
});

it("applies an unclocked rename after a quiet roster read but rejects stale titles", async () => {
  const { read, current, event } = await sidebar();
  await read(parent(300, all), true);
  const patch = { reason: "patch", sessionKey: background.key, sessionId: background.sessionId };
  event({ ...patch, label: "Fresh" });
  expect(current().label).toBe("Fresh");
  event({ ...patch, label: "Stale", snapshotAt: 200 });
  expect(current().label).toBe("Fresh");
});

it("keeps a quiet roster sample after the parent leaves All and its run settles", async () => {
  const running = { ...parent(100, active, "Current"), ...activeRun };
  const { sessions, read, current } = await sidebar(running);
  await read({ ...running, snapshotAt: 300, childSessions: all }, true);
  await read({ ...background, key: "agent:main:other", sessionId: "other" }, true);
  expect(
    sessions.reconcileRunTerminal({
      sessionKeys: [background.key],
      runId: "new-run",
      status: "done",
      endedAt: 10,
    }),
  ).toBe(true);
  await read(parent(200, active, "Stale"));
  expect(current().label).toBe("Current");
});
