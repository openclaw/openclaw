import { expect, it } from "vitest";
import { createSubagentRunRecord as makeRun } from "../../subagent-test-fixtures.test-helpers.js";
import { projectSubagentRunForSessionList } from "./subagent-delivery-state.js";
import {
  getSubagentRunByChildSessionKeyFromRuns as findChildRun,
  buildSubagentRunReadIndexFromRuns as indexRuns,
  listRunsForControllerFromRuns as listControlledRuns,
} from "./subagent-registry-queries.js";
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
