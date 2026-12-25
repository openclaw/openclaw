import { beforeEach, describe, expect, it, vi } from "vitest";
import { markAcpTurnActive } from "../../../acp/control-plane/active-turns.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import { countUntrackedActiveAcpRunsForOwner } from "../spawn/acp-spawn-admission.js";
import { projectSubagentRunForSessionList } from "./subagent-delivery-state.js";
import {
  buildScopedSubagentRunReadIndexFromRuns,
  listRunsForControllerFromRuns,
} from "./subagent-registry-queries.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { SubagentSessionReadLookup } from "./subagent-session-read-scope.js";

const mocks = vi.hoisted(() => {
  const liveRuns = new Map<string, SubagentRunRecord>();
  return {
    liveRuns,
    readSnapshot: new Map<string, SubagentRunRecord>(),
    getSubagentRunsForChildSession: vi.fn<(childSessionKey: string) => Iterable<SubagentRunRecord>>(
      () => [],
    ),
    getSubagentSessionListRunsSnapshotForRead: vi.fn<
      (runs: Map<string, SubagentRunRecord>) => Map<string, SubagentRunRecord>
    >(() => new Map()),
    getSubagentSessionListRunsSnapshotForChildSessions: vi.fn<
      (keys: readonly string[]) => Map<string, SubagentRunReadRecord>
    >(() => new Map()),
    getSubagentRunsSnapshotForChildSession: vi.fn<
      typeof import("./subagent-registry-state.js").getSubagentRunsSnapshotForChildSession
    >(async () => new Map()),
    getSubagentRunsSnapshotForRead: vi.fn<
      (runs: Map<string, SubagentRunRecord>) => Map<string, SubagentRunRecord>
    >(() => {
      throw new Error("unexpected full registry hydration");
    }),
  };
});

// mock-isolation: Scoped reads use fixture rows without initializing the live registry owner.
vi.mock("./subagent-registry-memory.js", () => ({
  getSubagentRunsForChildSession: mocks.getSubagentRunsForChildSession,
  getSubagentSessionReadLookup: (runs: ReadonlyMap<string, SubagentRunRecord>) =>
    new SubagentSessionReadLookup(runs),
  immutableSubagentRunSessionList: (entry: SubagentRunRecord) =>
    projectSubagentRunForSessionList(entry),
  subagentRuns: mocks.liveRuns,
}));

// mock-isolation: Scoped reads consume fixture snapshots without opening the shared-state worker.
vi.mock("./subagent-registry-state.js", () => ({
  getSubagentSessionListRunsSnapshotForRead: mocks.getSubagentSessionListRunsSnapshotForRead,
  getSubagentSessionListRunsSnapshotForChildSessions:
    mocks.getSubagentSessionListRunsSnapshotForChildSessions,
  getSubagentRunsSnapshotForChildSession: mocks.getSubagentRunsSnapshotForChildSession,
  getSubagentRunsSnapshotForRead: mocks.getSubagentRunsSnapshotForRead,
  prepareSubagentSessionListReadCache: async () => {},
  getSubagentSessionListRunsSnapshotForSessions: () => mocks.readSnapshot,
}));

function createRun(runId: string, overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    runId,
    childSessionKey: overrides.childSessionKey ?? `agent:main:subagent:${runId}`,
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "test task",
    cleanup: "keep",
    createdAt: 1,
    ...overrides,
    execution: overrides.execution ?? { status: "running" },
  };
}
const runMap = (...runs: SubagentRunRecord[]) => new Map(runs.map((run) => [run.runId, run]));
function publishLive(...runs: SubagentRunRecord[]) {
  for (const run of runs) {
    mocks.liveRuns.set(run.runId, run);
  }
}

it("keeps physical IDs, aliases, and requester/controller closures distinct through replacement", () => {
  const root = "agent:main:root";
  const controller = "agent:main:controller";
  const first = createRun("physical", {
    requesterSessionKey: root,
    controllerSessionKey: controller,
    swarmRunId: "slot",
    collect: true,
    swarmRequesterSessionKey: root,
  });
  const second = createRun("slot", {
    requesterSessionKey: first.childSessionKey,
    controllerSessionKey: root,
  });
  const lookup = new SubagentSessionReadLookup([
    ["slot", first],
    ["second-cache-key", second],
  ]);
  expect(lookup.selectRunIds(new Set(["slot"]))).toEqual(["slot", "second-cache-key"]);
  expect(lookup.selectRunIds(new Set(["physical"]))).toEqual(["slot"]);
  const matches = vi.fn(() => true);
  expect(lookup.someController(root, matches)).toBe(true);
  expect(matches.mock.calls).toEqual([["second-cache-key"]]);
  expect(lookup.selectControllers(new Set([root]))).toEqual(["second-cache-key"]);
  expect(lookup.selectControllers(new Set([root]), true)).toEqual(["slot", "second-cache-key"]);
  expect([...lookup.selectSessions([root], lookup).sessionKeys]).toEqual([
    root,
    first.childSessionKey,
    second.childSessionKey,
  ]);
  const moved = {
    ...first,
    requesterSessionKey: "agent:main:moved",
    controllerSessionKey: root,
    swarmRequesterSessionKey: controller,
  };
  lookup.set("slot", moved);
  matches.mockClear();
  expect(lookup.someController(controller, matches)).toBe(false);
  expect(lookup.someController(root, matches)).toBe(true);
  expect(matches).toHaveBeenCalledTimes(1);
  expect(lookup.selectControllers(new Set([controller]))).toEqual([]);
  expect(lookup.selectControllers(new Set([controller]), true)).toEqual(["slot"]);
  expect(lookup.selectControllers(new Set([root]))).toEqual(["slot", "second-cache-key"]);
  expect(lookup.selectSessions([root], lookup).cacheKeys).toEqual([]);
  lookup.set("slot", undefined);
  expect(lookup.selectControllers(new Set([controller]), true)).toEqual([]);
  expect(lookup.selectRunIds(new Set(["slot"]))).toEqual(["second-cache-key"]);
});

it("merges raw and canonical child matches once in each lookup's insertion order", () => {
  const root = "agent:main:root";
  const parent = createRun("parent", {
    childSessionKey: "subagent:parent",
    requesterSessionKey: root,
  });
  const retained = createRun("retained", {
    childSessionKey: parent.childSessionKey,
    childAgentId: "main",
  });
  const child = createRun("child", { requesterSessionKey: parent.childSessionKey });
  const leaf = createRun("leaf", { requesterSessionKey: child.childSessionKey });
  const unrelated = createRun("unrelated");
  const persisted = new SubagentSessionReadLookup(runMap(child, unrelated, parent, retained));
  const live = new SubagentSessionReadLookup(runMap(leaf, retained, parent, unrelated, child));

  using copies = vi.spyOn(Array.prototype, "toSorted");
  using sorts = vi.spyOn(Array.prototype, "sort");
  const selected = persisted.selectSessions([root], live);
  const orderingPasses = copies.mock.calls.length + sorts.mock.calls.length;
  expect(orderingPasses).toBeLessThanOrEqual(2);
  expect(selected.cacheKeys).toEqual(["child", "parent", "retained"]);
  expect(selected.liveCacheKeys).toEqual(["leaf", "retained", "parent", "child"]);
});

it("keeps a shared child reachable as raw and normalized registrations change", () => {
  const root = "agent:main:root";
  const raw = createRun("raw", { requesterSessionKey: root });
  const alias = createRun("alias", {
    requesterSessionKey: root.toUpperCase(),
    childSessionKey: "subagent:raw",
    childAgentId: "main",
  });
  const lookup = new SubagentSessionReadLookup(runMap(alias, raw));
  const select = () => lookup.selectSessions([root], lookup).cacheKeys;
  expect(select()).toEqual(["alias", "raw"]);

  lookup.set("raw", undefined);
  expect(select()).toEqual(["alias"]);
  lookup.set("alias", { ...alias, childSessionKey: raw.childSessionKey });
  expect(select()).toEqual(["alias"]);
  lookup.set("alias", { ...alias, requesterSessionKey: "agent:main:moved" });
  expect(select()).toEqual([]);
});

it.each(["canonical", "retained", "bare"] as const)(
  "selects casing variants through descendant reads (%s)",
  (spelling) => {
    const root = "agent:main:subagent:case-root";
    const childKey = "agent:main:subagent:case-child";
    const parent = createRun("case-parent", {
      childSessionKey: spelling === "bare" ? "subagent:case-root" : root.toUpperCase(),
      childAgentId: "main",
      execution: { status: "terminal", endedAt: 1 },
      cleanupCompletedAt: 2,
    });
    const child = createRun("case-child", {
      requesterSessionKey:
        spelling === "bare"
          ? "subagent:case-root"
          : spelling === "canonical"
            ? root
            : root.toUpperCase(),
      requesterAgentId: "main",
      childSessionKey: spelling === "bare" ? "subagent:case-child" : childKey.toUpperCase(),
      childAgentId: "main",
    });
    const leaf = createRun("case-leaf", {
      requesterSessionKey: spelling === "bare" ? "subagent:case-child" : childKey,
      requesterAgentId: "main",
      childAgentId: "main",
    });
    const rows = new Map([parent, child, leaf].map((entry) => [entry.runId, entry]));
    const lookup = new SubagentSessionReadLookup(rows);
    const selected = lookup.selectSessions([root.toUpperCase()], lookup).cacheKeys;
    expect.soft(selected).toEqual([parent.runId, child.runId, leaf.runId]);
    const index = buildScopedSubagentRunReadIndexFromRuns(rows, root.toUpperCase(), "main");
    expect(index.countPendingDescendantRuns(root)).toBe(2);
    expect(index.countPendingDescendantRuns(root, { childSessionKeys: [childKey] })).toBe(2);
    expect(index.listDescendantRunsForRequester(root).map((entry) => entry.runId)).toEqual([
      child.runId,
      leaf.runId,
    ]);
    lookup.set(leaf.runId, { ...leaf, requesterSessionKey: "agent:main:another-parent" });
    expect(lookup.selectSessions([root], lookup).cacheKeys).toEqual([parent.runId, child.runId]);
    lookup.set(child.runId, { ...child, requesterSessionKey: "agent:main:another-parent" });
    expect(lookup.selectSessions([root], lookup).cacheKeys).toEqual([parent.runId]);
  },
);

it.each(
  (["snapshot", "live"] as const).flatMap((layout) =>
    [false, true].map((reverse) => ({ layout, reverse })),
  ),
)(
  "keeps independent alias generations visible ($layout, reverse=$reverse)",
  ({ layout, reverse }) => {
    const root = "agent:main:alias-root";
    const address = "agent:main:subagent:alias-child";
    const cleaned = createRun("cleaned-bare", {
      requesterSessionKey: root,
      requesterAgentId: "main",
      childSessionKey: "subagent:alias-child",
      childAgentId: "main",
      generation: 4,
      execution: { status: "terminal", endedAt: 1 },
      cleanupCompletedAt: 2,
    });
    const pending = createRun("pending-qualified", {
      requesterSessionKey: root,
      requesterAgentId: "main",
      childSessionKey: address,
      childAgentId: "main",
      generation: 1,
    });
    const leaf = createRun("alias-leaf", {
      requesterSessionKey: address,
      requesterAgentId: "main",
      childAgentId: "main",
    });
    const cycle = createRun("alias-cycle", {
      requesterSessionKey: address,
      requesterAgentId: "main",
      childSessionKey: root,
      childAgentId: "main",
    });
    const entries = [cleaned, pending, leaf, cycle];
    if (reverse) {
      entries.reverse();
    }
    const rows = runMap(...entries.filter((entry) => layout === "snapshot" || entry !== cleaned));
    const index = buildScopedSubagentRunReadIndexFromRuns(
      rows,
      root,
      "main",
      undefined,
      undefined,
      {
        inMemoryRuns: layout === "live" ? [cleaned] : [],
      },
    );
    expect(index.countPendingDescendantRuns(root)).toBe(2);
    expect(
      index
        .listDescendantRunsForRequester(root)
        .map((entry) => entry.runId)
        .toSorted(),
    ).toEqual([cleaned.runId, leaf.runId, pending.runId].toSorted());
  },
);

it("refreshes configured alias ownership without rescanning unchanged rows after a patch", () => {
  const config = (agentId: string): OpenClawConfig => ({
    agents: {
      ownership: "explicit",
      defaults: { sessionStore: { agentId } },
      entries: { ops: {}, research: {} },
    },
    session: { store: "/stores/shared.sqlite" },
  });
  const ops = config("ops");
  const research = config("research");
  const child = createRun("alias-child", {
    requesterSessionKey: "shared",
    childAgentId: "main",
  });
  let unrelatedReads = 0;
  const unrelated = new Proxy(createRun("unrelated"), {
    get(target, key, receiver) {
      if (key === "requesterSessionKey") {
        unrelatedReads++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const lookup = new SubagentSessionReadLookup(runMap(child, unrelated));
  const select = (owner: string, cfg: OpenClawConfig) =>
    lookup.selectSessions([`agent:${owner}:shared`], lookup, { cfg }).cacheKeys;
  expect(select("ops", ops)).toEqual([child.runId]);
  unrelatedReads = 0;
  expect(select("ops", ops)).toEqual([child.runId]);
  expect(unrelatedReads).toBe(0);
  expect(select("ops", research)).toEqual([]);
  expect(select("research", research)).toEqual([child.runId]);
  expect(unrelatedReads).toBe(0);
  unrelatedReads = 0;
  lookup.set(child.runId, { ...child, requesterAgentId: "ops" });
  expect(select("ops", research)).toEqual([child.runId]);
  expect(select("research", research)).toEqual([]);
  expect(unrelatedReads).toBe(0);
  lookup.set(child.runId, { ...child, requesterAgentId: "bad/owner" });
  expect(select("ops", research)).toEqual([]);
  expect(select("research", research)).toEqual([]);
});

it.each([
  [
    "agent:main:matrix:channel:!AbC:Example.org",
    "AGENT:MAIN:MATRIX:CHANNEL:!AbC:Example.org",
    "agent:main:matrix:channel:!abc:example.org",
  ],
  ["agent:main:signal:group:AbC=", "AGENT:MAIN:SIGNAL:GROUP:AbC=", "agent:main:signal:group:abc="],
])("preserves opaque peer identity in descendant reads (%s)", (root, spelling, other) => {
  const first = createRun("opaque-first", {
    requesterSessionKey: root,
    requesterAgentId: "main",
    childAgentId: "main",
  });
  const second = createRun("opaque-second", {
    requesterSessionKey: other,
    requesterAgentId: "main",
    childAgentId: "main",
  });
  const rows = new Map([first, second].map((entry) => [entry.runId, entry]));
  const lookup = new SubagentSessionReadLookup(rows);
  expect.soft(lookup.selectSessions([spelling], lookup).cacheKeys).toEqual([first.runId]);
  const index = buildScopedSubagentRunReadIndexFromRuns(rows, spelling, "main");
  expect(index.listDescendantRunsForRequester(root).map((entry) => entry.runId)).toEqual([
    first.runId,
  ]);
});

describe("subagent registry scoped reads", () => {
  let mod: typeof import("./subagent-registry-read.js");

  beforeEach(async () => {
    mocks.liveRuns.clear();
    mocks.readSnapshot.clear();
    mocks.getSubagentRunsForChildSession.mockReset().mockReturnValue([]);
    mocks.getSubagentSessionListRunsSnapshotForRead.mockReset().mockReturnValue(new Map());
    mocks.getSubagentSessionListRunsSnapshotForChildSessions.mockReset().mockReturnValue(new Map());
    mocks.getSubagentRunsSnapshotForChildSession.mockReset().mockResolvedValue(new Map());
    mocks.getSubagentRunsSnapshotForRead.mockReset().mockImplementation(() => {
      throw new Error("unexpected full registry hydration");
    });
    mod = await import("./subagent-registry-read.js");
  });

  it.each(["snapshot", "live"])(
    "uses the latest %s generation without full hydration",
    async (source) => {
      const childSessionKey = "agent:main:subagent:child";
      const older = createRun("older", { childSessionKey, generation: 1, createdAt: 200 });
      const latest = createRun("latest", { childSessionKey, generation: 2, createdAt: 100 });
      if (source === "live") {
        publishLive(older, latest);
      } else {
        mocks.getSubagentRunsSnapshotForChildSession.mockResolvedValue(runMap(older, latest));
        mocks.getSubagentSessionListRunsSnapshotForRead.mockReturnValue(runMap(older, latest));
        expect(await mod.getLatestSubagentRunByChildSessionKey(childSessionKey)).toEqual(latest);
      }
      expect(
        mod.buildSubagentSessionListReadIndex().getSessionDisplayFacts(childSessionKey)?.identity,
      ).toEqual(source === "live" ? projectSubagentRunForSessionList(latest) : latest);
      expect(mocks.getSubagentRunsSnapshotForChildSession).toHaveBeenCalledTimes(
        source === "live" ? 0 : 1,
      );
      expect(mocks.getSubagentRunsSnapshotForRead).not.toHaveBeenCalled();
    },
  );

  it.each([
    { storePath: null, ids: ["unknown"], excluded: "unknown" },
    { storePath: "store-a", ids: ["a"], excluded: "grandchild" },
  ])(
    "scopes requester root edges to $storePath while retaining child-agent descendants",
    ({ storePath, ids, excluded }) => {
      const root = "agent:main:root";
      const child = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
        createRun(runId, {
          requesterSessionKey: root,
          requesterAgentId: "main",
          requesterStorePath: "store-a",
          ...overrides,
        });
      const parent = child("a", {
        childSessionKey: "agent:research:subagent:a",
        execution: { status: "terminal", endedAt: 100 },
        cleanupCompletedAt: 200,
      });
      const runs = [
        parent,
        child("b", { requesterStorePath: "store-b" }),
        child("unknown", { requesterStorePath: undefined }),
        child("grandchild", {
          requesterSessionKey: parent.childSessionKey,
          requesterAgentId: "research",
          requesterStorePath: "research-store",
        }),
        child("other-agent", { requesterAgentId: "other" }),
      ];
      publishLive(...runs);
      expect(
        mod
          .listSubagentRunsForRequester(root, {
            requesterAgentId: "main",
            requesterStorePath: storePath,
          })
          .map((run) => run.runId),
      ).toEqual(ids);
      expect(
        buildScopedSubagentRunReadIndexFromRuns(
          mocks.liveRuns,
          root,
          "main",
          storePath,
        ).countActiveDescendantRuns(root),
      ).toBe(1);
      expect(
        buildScopedSubagentRunReadIndexFromRuns(
          mocks.liveRuns,
          root,
          "main",
          storePath,
        ).hasDescendantRunAwaitingSettle(root, excluded),
      ).toBe(false);
    },
  );

  it("keeps an older live ACP child tracked despite newer terminal history", () => {
    const childSessionKey = "agent:main:acp:capacity-child";
    const ownerKey = "agent:main:subagent:capacity-owner";
    const older = createRun("capacity-active", {
      childSessionKey,
      requesterSessionKey: ownerKey,
      generation: 1,
      createdAt: Date.now() - 3 * 60 * 60_000,
    });
    const latest = createRun("capacity-terminal", {
      childSessionKey,
      requesterSessionKey: ownerKey,
      generation: 2,
      createdAt: Date.now(),
      execution: { status: "terminal", endedAt: Date.now() },
    });
    publishLive(older, latest);
    mocks.getSubagentSessionListRunsSnapshotForChildSessions.mockReturnValue(
      new Map([older, latest].map((row) => [row.runId, projectSubagentRunForSessionList(row)])),
    );
    const claim = claimAgentRunContext(
      older.runId,
      { sessionKey: childSessionKey },
      { trackOwner: true, ownsContext: true },
    );
    const releaseTurn = markAcpTurnActive({
      agentId: "main",
      sessionKey: childSessionKey,
      ownerSessionKey: ownerKey,
    });
    try {
      expect(countUntrackedActiveAcpRunsForOwner(ownerKey)).toBe(0);
      releaseAgentRunContext(older.runId, claim);
      expect(countUntrackedActiveAcpRunsForOwner(ownerKey)).toBe(1);
      expect(countUntrackedActiveAcpRunsForOwner(ownerKey, new Set([childSessionKey]))).toBe(0);
      expect(mocks.getSubagentRunsSnapshotForChildSession).not.toHaveBeenCalled();
      expect(mocks.getSubagentRunsSnapshotForRead).not.toHaveBeenCalled();
    } finally {
      releaseTurn?.();
      releaseAgentRunContext(older.runId, claim);
    }
  });

  it("checks requester liveness without visiting unrelated retained runs", () => {
    const childSessionKey = "agent:main:subagent:requester";
    const older = createRun("requester-older", { childSessionKey, generation: 1 });
    const latest = createRun("requester-latest", {
      childSessionKey,
      generation: 2,
      execution: { status: "terminal", endedAt: 10 },
    });
    let unrelatedReads = 0;
    for (let index = 0; index < 32; index += 1) {
      const unrelated = createRun(`retained-${index}`, {
        execution: { status: "terminal", endedAt: 10 },
      });
      Object.defineProperty(unrelated, "childSessionKey", {
        get() {
          unrelatedReads += 1;
          return `agent:main:subagent:retained-${index}`;
        },
      });
      publishLive(unrelated);
    }
    publishLive(older, latest);
    mocks.getSubagentRunsForChildSession.mockReturnValue([older, latest]);
    const claim = claimAgentRunContext(
      older.runId,
      { sessionKey: childSessionKey },
      { trackOwner: true, ownsContext: true },
    );
    try {
      expect(mod.isSubagentSessionRunActive(childSessionKey)).toBe(false);
      mocks.liveRuns.delete(latest.runId);
      mocks.getSubagentRunsForChildSession.mockReturnValue([older]);
      expect(mod.isSubagentSessionRunActive(childSessionKey)).toBe(true);
      releaseAgentRunContext(older.runId, claim);
      expect(mod.isSubagentSessionRunActive(childSessionKey)).toBe(false);
      expect(unrelatedReads).toBe(0);
    } finally {
      releaseAgentRunContext(older.runId, claim);
    }
  });

  it("selects live controller roots while retaining legacy requester-owned runs", () => {
    const controllerSessionKey = "agent:main:controller";
    const explicit = createRun("explicit", {
      controllerSessionKey,
      requesterSessionKey: "agent:main:other",
    });
    const legacy = createRun("legacy", { requesterSessionKey: controllerSessionKey });
    const other = createRun("other", {
      controllerSessionKey: "agent:main:other-controller",
      requesterSessionKey: controllerSessionKey,
    });
    publishLive(explicit, legacy, other);
    expect(listRunsForControllerFromRuns(mocks.liveRuns, controllerSessionKey)).toEqual([
      explicit,
      legacy,
    ]);
    expect(mocks.getSubagentRunsSnapshotForRead).not.toHaveBeenCalled();
  });

  it("keeps every bound read equivalent to its documented snapshot scope", async () => {
    const now = Date.now();
    const root = "agent:main:root";
    const reusedChild = "agent:main:subagent:reused";
    const parent = "agent:main:subagent:parent";
    const row = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
      createRun(runId, {
        requesterSessionKey: root,
        createdAt: now - 5_000,
        execution: { status: "running", startedAt: now - 4_900 },
        ...overrides,
      });
    const oldActive = row("run-reused-active", {
      childSessionKey: reusedChild,
      generation: 1,
    });
    const freshTerminal = row("run-reused-terminal", {
      childSessionKey: reusedChild,
      requesterOrigin: { channel: "discord", to: " room " },
      generation: 2,
      spawnMode: "run",
      cleanupCompletedAt: now - 1_000,
      execution: { status: "terminal", startedAt: now - 3_900, endedAt: now - 2_000 },
    });
    const parentRun = row("parent", {
      requesterAgentId: "main",
    });
    const foreignActive = row("foreign", {
      childSessionKey: "agent:research:subagent:foreign",
      requesterAgentId: "research",
    });
    const pendingRun = row("pending", {
      requesterSessionKey: parent,
      execution: { status: "terminal", startedAt: now - 1_900, endedAt: now - 1_500 },
    });
    const settledRun = row("settled", {
      requesterSessionKey: parent,
      cleanupCompletedAt: now - 1_200,
      execution: { status: "terminal", startedAt: now - 1_700, endedAt: now - 1_300 },
    });
    const suspendedRun = row("suspended", {
      requesterSessionKey: parent,
      delivery: { status: "suspended" },
      execution: { status: "terminal", startedAt: now - 1_500, endedAt: now - 1_100 },
    });
    const snapshot = runMap(
      oldActive,
      freshTerminal,
      parentRun,
      foreignActive,
      pendingRun,
      settledRun,
      suspendedRun,
    );
    const childSnapshot = runMap(oldActive, freshTerminal);
    publishLive(freshTerminal, parentRun);
    mocks.getSubagentRunsForChildSession.mockImplementation((childSessionKey) =>
      [...mocks.liveRuns.values()].filter((run) => run.childSessionKey === childSessionKey),
    );
    mocks.getSubagentRunsSnapshotForRead.mockReturnValue(snapshot);
    mocks.getSubagentRunsSnapshotForChildSession.mockResolvedValue(childSnapshot);
    mocks.getSubagentSessionListRunsSnapshotForRead.mockReturnValue(snapshot);

    expect(
      [undefined, "main"].map((owner) =>
        buildScopedSubagentRunReadIndexFromRuns(snapshot, root, owner).countActiveDescendantRuns(
          root,
        ),
      ),
    ).toEqual([2, 1]);
    mocks.readSnapshot = snapshot;
    expect(await mod.countPendingDescendantRuns(root, () => {})).toBe(4);
    expect(
      buildScopedSubagentRunReadIndexFromRuns(snapshot, root).hasDescendantRunAwaitingSettle(
        root,
        pendingRun.runId,
      ),
    ).toBe(true);
    expect(await mod.getLatestSubagentRunByChildSessionKey(reusedChild)).toBe(freshTerminal);
    expect(
      mod.buildSubagentSessionListReadIndex(now).getSessionDisplayFacts(reusedChild)?.identity,
    ).toEqual(projectSubagentRunForSessionList(freshTerminal));
    expect(mod.getLatestLiveSubagentRunByChildSessionKey(reusedChild)).toBe(freshTerminal);
    expect(mod.isSubagentSessionRunActive(parent)).toBe(false);
    expect(mod.listSubagentRunsForRequester(root)).toEqual([freshTerminal, parentRun]);
    expect(await mod.resolveRequesterForChildSession(reusedChild)).toEqual({
      requesterSessionKey: root,
      requesterOrigin: { channel: "discord", to: "room" },
    });
    expect(await mod.shouldIgnorePostCompletionAnnounceForSession(reusedChild)).toBe(true);
  });
});
