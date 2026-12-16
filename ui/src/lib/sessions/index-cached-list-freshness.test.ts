// @vitest-environment node
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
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
  harness.emitEvent({
    type: "event",
    event: "sessions.changed",
    payload: {
      agentId: "main",
      reason: "run-capacity",
      session,
      ancestorSessions: [],
      ts: session.snapshotAt,
    },
  });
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

it.each([
  [200, 300],
  [300, 200],
])(
  "keeps child membership scoped with roster and Active snapshots %i and %i",
  async (rosterAt, activeAt) => {
    const roster = {
      source: "agent-roster" as const,
      archivedFilter: "all" as const,
      limit: 300,
      backgroundOnly: true,
    };
    const active = ["agent:main:active"];
    const all = [...active, "agent:main:archived"];
    let page = sessionsResult([{ ...background, childSessions: active }]);
    const { sessions } = setup(async () => structuredClone(page));
    const stop = sessions.subscribeList(roster, () => {});
    try {
      await sessions.refresh({ agentId: "main", force: true });
      page = sessionsResult([
        { ...background, snapshotAt: rosterAt, label: "Renamed", childSessions: all },
      ]);
      await sessions.refreshList(roster);
      expect(sessions.state.result?.sessions[0]).toMatchObject({
        label: "Renamed",
        childSessions: active,
      });
      expect(sessions.listSnapshot(roster).result?.sessions[0]?.childSessions).toEqual(all);
      page = sessionsResult([{ ...background, snapshotAt: activeAt }]);
      await sessions.refresh({ agentId: "main", force: true });
      expect(sessions.state.result?.sessions[0]?.childSessions).toBeUndefined();
      if (activeAt < rosterAt) {
        expect(sessions.state.result?.sessions[0]?.label).toBe("Renamed");
      }
      expect(sessions.listSnapshot(roster).result?.sessions[0]?.childSessions).toEqual(all);
    } finally {
      stop();
    }
  },
);

it("accepts live child additions and clears after a broader roster refresh", async () => {
  const roster = { archivedFilter: "all" as const, limit: 300 };
  const active = ["agent:main:active"];
  let page = sessionsResult([{ ...background, childSessions: active }]);
  const harness = setup(async () => structuredClone(page));
  const { sessions } = harness;
  const stop = sessions.subscribeList(roster, () => {});
  try {
    await sessions.refresh({ agentId: "main", force: true });
    page = sessionsResult([
      { ...background, snapshotAt: 300, childSessions: [...active, "agent:main:archived"] },
    ]);
    await sessions.refreshList(roster);
    emitRuntime(harness, { ...page.sessions[0]!, snapshotAt: 350, label: "Live rename" });
    expect(sessions.state.result?.sessions[0]).toMatchObject({
      label: "Live rename",
      childSessions: active,
    });
    const added = [...active, "agent:main:second"];
    harness.emitEvent({
      type: "event",
      event: "sessions.changed",
      payload: {
        agentId: "main",
        reason: "patch",
        session: {
          ...background,
          key: "agent:main:second",
          sessionId: "second",
          snapshotAt: 400,
          parentSessionKey: background.key,
          archived: false,
        },
        ancestorSessions: [{ ...background, snapshotAt: 400, childSessions: added }],
        ts: 400,
      },
    });
    expect(sessions.state.result?.sessions[0]?.childSessions).toEqual(added);
    emitRuntime(harness, { ...background, snapshotAt: 500 });
    expect(sessions.state.result?.sessions[0]?.childSessions).toBeUndefined();
  } finally {
    stop();
  }
});

it("does not resurrect a child after an empty parent snapshot confirms no links", async () => {
  const roster = { archivedFilter: "all" as const, limit: 300 };
  let page = sessionsResult([background]);
  const harness = setup(async () => structuredClone(page));
  const { sessions } = harness;
  const stop = sessions.subscribeList(roster, () => {});
  try {
    await sessions.refresh({ agentId: "main", force: true });
    page = sessionsResult([
      { ...background, snapshotAt: 300, childSessions: ["agent:main:archived"] },
    ]);
    await sessions.refreshList(roster);
    emitRuntime(harness, { ...background, snapshotAt: 400 });
    page = sessionsResult([{ ...background, snapshotAt: 200, childSessions: ["agent:main:old"] }]);
    await sessions.refresh({ agentId: "main", force: true });
    expect(sessions.state.result?.sessions[0]?.childSessions).toBeUndefined();
  } finally {
    stop();
  }
});

it.each([false, true])(
  "retains the original Active sample through an uncertain rename (observed %s)",
  async (observed) => {
    const active = ["agent:main:active"];
    let page = sessionsResult([{ ...background, childSessions: active }]);
    const harness = setup(async () => structuredClone(page));
    const { sessions } = harness;
    await sessions.refresh({ agentId: "main", force: true });
    const observer = observed
      ? sessions.observeRow({ key: background.key, agentId: "main" }, () => {})
      : undefined;
    try {
      emitRuntime(harness, {
        ...background,
        snapshotAt: 300,
        label: "Renamed",
        childSessions: [...active, "agent:main:archived"],
      });
      expect(sessions.projectRows(sessions.state.result!.sessions)[0]?.childSessions).toEqual(
        active,
      );
      page = sessionsResult([{ ...background, snapshotAt: 200 }]);
      await sessions.refresh({ agentId: "main", force: true });
      expect(sessions.state.result?.sessions[0]?.childSessions).toBeUndefined();
      expect(sessions.state.result?.sessions[0]?.label).toBe("Renamed");
    } finally {
      observer?.dispose();
    }
  },
);

it("keeps descriptor reads and partial renames from changing either list's child scope", async () => {
  const active = ["agent:main:active"];
  const all = [...active, "agent:main:archived"];
  const roster = { archivedFilter: "all" as const, limit: 300 };
  let page = sessionsResult([{ ...background, childSessions: active }]);
  const { sessions, emitEvent } = setup(async () => structuredClone(page));
  await sessions.refresh({ agentId: "main", force: true });
  const observer = sessions.observeRow({ key: background.key, agentId: "main" }, () => {});
  const stop = sessions.subscribeList(roster, () => {});
  try {
    page = sessionsResult([{ ...background, snapshotAt: 200, childSessions: all }]);
    await sessions.refreshList(roster);
    emitEvent({
      type: "event",
      event: "sessions.changed",
      payload: {
        reason: "patch",
        sessionKey: background.key,
        sessionId: background.sessionId,
        label: "Partial",
        snapshotAt: 300,
      },
    });
    expect(observer.row?.label).toBe("Partial");
    expect
      .soft(sessions.projectRows(sessions.listSnapshot(roster).result!.sessions)[0]?.childSessions)
      .toEqual(all);
    observer.captureReconcile()({
      ...background,
      snapshotAt: 400,
      childSessions: all,
      label: "Described",
    });
    expect(sessions.state.result?.sessions[0]).toMatchObject({
      label: "Described",
      childSessions: active,
    });
  } finally {
    stop();
    observer.dispose();
  }
});

it("does not broaden parent links when the selected child is archived", async () => {
  const key = "agent:main:active";
  const child = { ...background, key, sessionId: "selected", parentSessionKey: background.key };
  const { gateway, sessions, emitEvent } = setup(async () =>
    sessionsResult([{ ...background, childSessions: [key] }, child]),
  );
  gateway.snapshot.sessionKey = key;
  await sessions.refresh({ agentId: "main", force: true });
  emitEvent({
    type: "event",
    event: "sessions.changed",
    payload: {
      reason: "patch",
      session: { ...child, archived: true, snapshotAt: 200 },
      ancestorSessions: [
        { ...background, snapshotAt: 200, childSessions: [key, "agent:main:archived"] },
      ],
    },
  });
  expect(
    sessions.state.result?.sessions.find((row) => row.key === background.key)?.childSessions,
  ).toEqual([]);
  expect(sessions.state.result?.sessions.find((row) => row.key === key)?.archived).toBe(true);
});

it("preserves Active membership when older and newer chat history arrive", async () => {
  const active = ["agent:main:active"];
  const { sessions } = setup(async () =>
    sessionsResult([{ ...background, snapshotAt: 300, label: "Active", childSessions: active }]),
  );
  await sessions.refresh({ agentId: "main", force: true });
  for (const snapshotAt of [200, 400]) {
    sessions.captureReconcile()({
      ...background,
      snapshotAt,
      label: "History",
      childSessions: [...active, "agent:main:archived"],
    });
    expect(sessions.state.result?.sessions[0]).toMatchObject({
      label: snapshotAt === 200 ? "Active" : "History",
      childSessions: active,
    });
  }
});

it("shares new history links with a loaded All list without changing Active", async () => {
  const active = ["agent:main:active"];
  const all = [...active, "agent:main:archived-a"];
  const roster = { archivedFilter: "all" as const, limit: 300 };
  let page = sessionsResult([{ ...background, childSessions: active }]);
  const { sessions } = setup(async () => structuredClone(page));
  const stop = sessions.subscribeList(roster, () => {});
  try {
    await sessions.refresh({ agentId: "main", force: true });
    page = sessionsResult([{ ...background, snapshotAt: 200, childSessions: all }]);
    await sessions.refreshList(roster);
    const added = [...all, "agent:main:archived-b"];
    sessions.captureReconcile()({ ...background, snapshotAt: 300, childSessions: added });
    expect(sessions.state.result?.sessions[0]?.childSessions).toEqual(active);
    expect(sessions.listSnapshot(roster).result?.sessions[0]?.childSessions).toEqual(added);
    sessions.captureReconcile()({ ...background, snapshotAt: 250, childSessions: all });
    expect(sessions.listSnapshot(roster).result?.sessions[0]?.childSessions).toEqual(added);
  } finally {
    stop();
  }
});
