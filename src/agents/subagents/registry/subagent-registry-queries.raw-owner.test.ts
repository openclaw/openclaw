import { expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createSubagentRunRecord as makeRun } from "../../subagent-test-fixtures.test-helpers.js";
import { projectSubagentRunForSessionList } from "./subagent-delivery-state.js";
import {
  getSubagentRunByChildSessionKeyFromRuns as findChildRun,
  buildSubagentRunReadIndexFromRuns as indexRuns,
  buildScopedSubagentRunReadIndexFromRuns as scopedIndex,
  listRunsForControllerFromRuns as listControlledRuns,
} from "./subagent-registry-queries.js";
import { captureSubagentSessionListReadIndex } from "./subagent-registry-read-index.js";
import { countActiveSubagentRunsForSession as countActiveRuns } from "./subagent-registry-state.js";
import { buildSubagentRunView } from "./subagent-run-view.js";

function toRunMap<T extends { runId: string }>(...runs: T[]) {
  return new Map(runs.map((run) => [run.runId, run]));
}

const rawOwners = (owners: (string | undefined)[], now = Date.now()) =>
  owners.map((childAgentId, index) =>
    makeRun({
      runId: childAgentId ?? "legacy",
      childSessionKey: "global",
      childAgentId,
      createdAt: now - index,
      generation: index + 1,
    }),
  );

it.each(
  (["snapshot", "live"] as const).flatMap((layout) =>
    (["fixed", "ambiguous", "foreign", "invalid"] as const).map((mode) => ({ layout, mode })),
  ),
)("resolves legacy requester ownership in $layout reads ($mode)", ({ layout, mode }) => {
  const previous = getRuntimeConfigSnapshot();
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      ...(mode === "ambiguous" ? {} : { defaults: { sessionStore: { agentId: "ops" } } }),
      entries: { ops: {}, research: {} },
    },
    ...(mode === "ambiguous" ? {} : { session: { store: "/stores/shared.sqlite" } }),
  };
  setRuntimeConfigSnapshot(cfg);
  try {
    const now = Date.now();
    const parent = makeRun({
      runId: "legacy-parent",
      requesterSessionKey: "root",
      requesterAgentId: "ops",
      childSessionKey: "global",
      childAgentId: "ops",
      createdAt: now - 20,
      endedAt: now - 10,
      cleanupCompletedAt: now - 9,
    });
    const child = makeRun({
      runId: "legacy-child",
      requesterSessionKey: "global",
      requesterAgentId:
        mode === "foreign" ? "research" : mode === "invalid" ? "bad/owner" : undefined,
      childSessionKey: "agent:ops:subagent:legacy-child",
      childAgentId: "ops",
      createdAt: now - 5,
      startedAt: now - 4,
    });
    const index = captureSubagentSessionListReadIndex(
      toRunMap(parent, ...(layout === "snapshot" ? [child] : [])),
      now,
      layout === "live" ? [child] : [],
    );
    expect(index.countPendingDescendantRuns("root", { requesterAgentId: "ops" })).toBe(
      mode === "fixed" ? 1 : 0,
    );
    const removal = new Map([[child.runId, undefined]]);
    const updated = index.patch(
      layout === "snapshot" ? removal : new Map(),
      layout === "live" ? removal : new Map(),
      now,
    );
    expect(updated.countPendingDescendantRuns("root", { requesterAgentId: "ops" })).toBe(0);
  } finally {
    if (previous) {
      setRuntimeConfigSnapshot(previous);
    } else {
      clearRuntimeConfigSnapshot();
    }
  }
});

it("preserves distinct owners and unresolved diagnostic rows", () => {
  const now = Date.now();
  const view = buildSubagentRunView({
    runs: rawOwners(["main", undefined, "research"], now),
    recentMinutes: 30,
    countPendingDescendantRuns: () => 0,
    now,
  });
  expect(view.latest.map((entry) => entry.runId)).toEqual(["main", "legacy", "research"]);
});

it.each([
  [undefined, undefined],
  ["research", "research"],
  ["invalid/owner", undefined],
])("retains legacy raw rows while selecting owner %s", (owner, expected) => {
  const runs = toRunMap(...rawOwners([undefined, "main", "research"]));
  expect(findChildRun(runs, "global", owner)?.runId).toBe(expected);
});

it.each([
  ["agent:research:main", undefined, "research", true],
  ["agent:research:main", "main", "research", true],
  ["agent:research:main", "main", "main", false],
  ["global", "research", "research", true],
  ["global", "research", "main", false],
  ["global", undefined, "research", false],
] as const)(
  "scopes controller %s with requester owner %s to agent %s (matches=%s)",
  (controllerSessionKey, requesterAgentId, controllerAgentId, matches) => {
    const run = makeRun({ runId: "controlled", controllerSessionKey, requesterAgentId });
    expect(listControlledRuns(toRunMap(run), controllerSessionKey, controllerAgentId)).toEqual(
      matches ? [run] : [],
    );
  },
);

it.each([
  ["agent:invalid/owner:child", undefined, "main"],
  ["agent:main:", "main", "main"],
  ["agent:main:child", "research", "main"],
  ["global", "invalid/owner", "main"],
  ["agent:main:subagent:qualified", undefined, "research"],
])(
  "refuses invalid ownership: key %s, recorded %s, selected %s",
  (childSessionKey, childAgentId, owner) => {
    const run = makeRun({ runId: "invalid", childSessionKey, childAgentId });
    expect(findChildRun(toRunMap(run), run.childSessionKey, owner)).toBeNull();
  },
);
it.each(["none", "running", "pending"] as const)(
  "accounts for %s grandchildren below a delivered child",
  (status) => {
    const now = Date.now();
    const hasGrandchild = status !== "none";
    const parent = makeRun({
      runId: "parent",
      childSessionKey: "agent:main:subagent:parent",
      endedAt: now - (hasGrandchild ? 3_000 : 2_000),
    });
    const child = makeRun({
      runId: "delivered-child",
      requesterSessionKey: parent.childSessionKey,
      childSessionKey: "agent:main:subagent:delivered-child",
      endedAt: now - (hasGrandchild ? 2_000 : 1_000),
      delivery: { status: "delivered" },
    });
    const entries = [parent, child];
    if (hasGrandchild) {
      entries.push(
        makeRun({
          runId: "grandchild",
          requesterSessionKey: child.childSessionKey,
          childSessionKey: "agent:main:subagent:grandchild",
          createdAt: now - 1_000,
          startedAt: now - 1_000,
          ...(status === "running"
            ? { delivery: { status: "pending" } }
            : { endedAt: now, delivery: { status: "pending" } }),
        }),
      );
    }
    const runs = toRunMap(...entries);
    expect(countActiveRuns(runs, parent.requesterSessionKey)).toBe(hasGrandchild ? 1 : 0);
    for (const rows of [entries, entries.map(projectSubagentRunForSessionList)]) {
      const index = indexRuns({ runs: toRunMap(...rows) });
      const count = (excludeSettledDelivery = false) =>
        index.countPendingDescendantRuns(parent.childSessionKey, { excludeSettledDelivery });
      const pending = hasGrandchild ? 2 : 1;
      expect([count(), count(true), count()]).toEqual([pending, pending - 1, pending]);
    }
    expect(runs.get(child.runId)).toBe(child);
    expect(child.cleanupCompletedAt).toBeUndefined();
    expect(child.delivery?.status).toBe("delivered");
  },
);

it("scopes pending descendants to the selected child branches", () => {
  const now = Date.now();
  const worker = "agent:main:subagent:worker";
  const settled = makeRun({
    runId: "settled-own",
    requesterSessionKey: worker,
    childSessionKey: "agent:main:subagent:settled-own",
    endedAt: now - 1_000,
    delivery: { status: "delivered" },
  });
  const followup = makeRun({
    runId: "followup",
    requesterSessionKey: worker,
    childSessionKey: "agent:main:subagent:followup",
    createdAt: now - 500,
    startedAt: now - 500,
    delivery: { status: "pending" },
  });
  const index = indexRuns({ runs: toRunMap(settled, followup) });
  const count = (childSessionKeys?: string[]) =>
    index.countPendingDescendantRuns(worker, { excludeSettledDelivery: true, childSessionKeys });
  expect([count(), count([settled.childSessionKey]), count([followup.childSessionKey])]).toEqual([
    1, 0, 1,
  ]);
});

it("keeps raw requester descendant counts separate by owner", () => {
  const now = 3_000_000;
  const rows = ["main", "research"].map((requesterAgentId) =>
    makeRun({
      runId: `${requesterAgentId}-child`,
      requesterSessionKey: "global",
      requesterAgentId,
      childSessionKey: `agent:${requesterAgentId}:subagent:child`,
      childAgentId: requesterAgentId,
      createdAt: now - 100,
      startedAt: now - 50,
    }),
  );
  const index = indexRuns({ runs: toRunMap(...rows), inMemoryRuns: rows, now });
  const count = (requesterAgentId?: string) =>
    index.countPendingDescendantRuns("global", { requesterAgentId });
  expect([count("main"), count("research"), count(), count("main")]).toEqual([1, 1, 2, 1]);
});

it.each([
  { layout: "snapshot", bothOwners: false },
  { layout: "live", bothOwners: false },
  { layout: "snapshot", bothOwners: true },
  { layout: "live", bothOwners: true },
])("keeps nested raw descendants owned ($layout, both=$bothOwners)", ({ layout, bothOwners }) => {
  const now = 3_000_000;
  const owners = ["worker", "research"];
  const parents = owners.map((childAgentId, position) =>
    makeRun({
      runId: `${childAgentId}-branch`,
      requesterSessionKey: bothOwners || childAgentId === "worker" ? "root" : "foreign-root",
      requesterAgentId: bothOwners || childAgentId === "worker" ? "main" : "research",
      childSessionKey: "global",
      childAgentId,
      createdAt: now - 100 + position,
      endedAt: now - 50,
      cleanupCompletedAt: now - 40,
    }),
  );
  const leaf = (owner: string, ended: boolean) =>
    makeRun({
      runId: `${owner}-${ended ? "finished" : "active"}-leaf`,
      requesterSessionKey: "global",
      requesterAgentId: owner,
      childSessionKey: "leaf",
      childAgentId: owner,
      createdAt: now - (ended ? 5 : 20),
      ...(ended ? { endedAt: now - 3, cleanupCompletedAt: now - 2 } : { startedAt: now - 10 }),
    });
  const activeLeaves = owners.map((owner) => leaf(owner, false));
  const memory = layout === "live" ? activeLeaves : [];
  const runs = toRunMap(
    ...parents,
    ...(layout === "live" ? owners.map((owner) => leaf(owner, true)) : activeLeaves),
  );
  const index = indexRuns({ runs, inMemoryRuns: memory, now });
  const count = (key: string, requesterAgentId: string) =>
    index.countPendingDescendantRuns(key, { requesterAgentId });
  const expected = bothOwners ? 2 : 1;
  expect([
    count("root", "main"),
    count("global", "worker"),
    count("global", "research"),
    count("root", "main"),
  ]).toEqual([expected, 1, 1, expected]);
  const scoped = scopedIndex(runs, "root", "main", undefined, undefined, {
    inMemoryRuns: memory,
    now,
  });
  expect(scoped.countActiveDescendantRuns("root")).toBe(expected);
  expect(scoped.hasUnendedRuns("root")).toBe(true);
  expect(scoped.hasDescendantRunAwaitingSettle("root")).toBe(true);
  expect(
    scoped
      .listDescendantRunsForRequester("root")
      .map((entry) => entry.runId)
      .toSorted(),
  ).toEqual(
    (bothOwners ? [...parents, ...activeLeaves] : [parents[0]!, activeLeaves[0]!])
      .map((entry) => entry.runId)
      .toSorted(),
  );
  const removal = new Map([[activeLeaves[0]!.runId, undefined]]);
  const updated = index.patch(
    layout === "snapshot" ? removal : new Map(),
    layout === "live" ? removal : new Map(),
    now,
  );
  expect(updated.countPendingDescendantRuns("root", { requesterAgentId: "main" })).toBe(
    expected - 1,
  );
  expect(updated.countPendingDescendantRuns("global", { requesterAgentId: "research" })).toBe(1);
});

it.each(["snapshot", "live"])("retains unresolved child leaves per requester (%s)", (layout) => {
  const now = 3_000_000;
  const makeLeaf = (requesterAgentId: string, ended: boolean) =>
    makeRun({
      runId: `${requesterAgentId}-unresolved`,
      requesterSessionKey: "root",
      requesterAgentId,
      childSessionKey: "unresolved",
      childAgentId: undefined,
      createdAt: now - (requesterAgentId === "main" ? 20 : 10),
      ...(ended ? { endedAt: now - 3, cleanupCompletedAt: now - 2 } : { startedAt: now - 5 }),
    });
  const live = [makeLeaf("main", false), makeLeaf("research", false)];
  const runs = toRunMap(
    ...(layout === "live" ? [makeLeaf("main", true), makeLeaf("research", true)] : live),
  );
  const memory = layout === "live" ? live : [];
  const index = indexRuns({ runs, inMemoryRuns: memory, now });
  expect(index.countPendingDescendantRuns("root", { requesterAgentId: "main" })).toBe(1);
  expect(index.countPendingDescendantRuns("root", { requesterAgentId: "research" })).toBe(1);
  expect(
    scopedIndex(runs, "root", "main", undefined, undefined, { inMemoryRuns: memory, now })
      .listDescendantRunsForRequester("root")
      .map((entry) => entry.runId),
  ).toEqual(["main-unresolved"]);
});
