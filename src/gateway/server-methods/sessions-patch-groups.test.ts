import { expect, it } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { runSessionPatchGroups } from "./sessions-patch-groups.js";
import type { PreparedPatchTarget } from "./sessions-patch-types.js";

function target(index: number, agentId: string, depth?: number): PreparedPatchTarget {
  const key = "agent:" + agentId + ":dashboard:" + index;
  return {
    index,
    key,
    canonicalKey: key,
    targetAgentId: agentId,
    archiveActor: undefined,
    storePath: agentId + ".sqlite",
    initialTarget: {
      agentId,
      storePath: agentId + ".sqlite",
      canonicalKey: key,
      storeKeys: [key],
      store: {},
    },
    lifecycleIdentities: [key],
    fullPatch: {
      key,
      archived: true,
      ...(depth === undefined
        ? {}
        : {
            expectedSidebarAncestors: Array.from({ length: depth }, (_, ancestor) => ({
              key: "ancestor-" + ancestor,
              expectedSessionId: "ancestor-" + ancestor,
              expectedSidebarRoot: false,
              expectedCategory: null,
            })),
          }),
    },
    archivePreparation: {
      canonicalKey: key,
      drain: {
        handoffToMutation() {},
        release() {},
        hasAuthoritativeWork: () => false,
      },
    },
  };
}

it("settles deepest tree targets before parents across interleaved stores", async () => {
  const gate = createEnteredGate();
  const calls: number[][] = [];
  const running = runSessionPatchGroups(
    [target(0, "main", 0), target(1, "other", 1), target(2, "main", 2)],
    async (group) => {
      calls.push(group.map((entry) => entry.index));
      if (group[0]?.index === 2) {
        await gate.hold();
      }
    },
  );
  await gate.entered;
  try {
    expect(calls).toEqual([[2]]);
  } finally {
    gate.release();
    await running;
  }
  expect(calls).toEqual([[2], [1], [0]]);
});

it("keeps ordinary patches grouped by physical store and omits undrained archive targets", async () => {
  const failed = target(3, "other");
  failed.archivePreparation = undefined;
  const calls: number[][] = [];
  await runSessionPatchGroups(
    [target(0, "main"), target(1, "other"), target(2, "main"), failed],
    async (group) => {
      calls.push(group.map((entry) => entry.index));
    },
  );
  expect(calls).toEqual([[0, 2], [1]]);
});

it("batches same-depth tree siblings per store while keeping child-before-parent waves", async () => {
  const parentA = target(0, "main");
  const parentB = target(1, "main");
  const childA1 = target(2, "main", 1);
  const childA2 = target(3, "main", 1);
  const childB1 = target(4, "other", 1);
  const calls: Array<{ indices: number[]; isolate: boolean }> = [];
  await runSessionPatchGroups(
    [parentA, childA1, parentB, childB1, childA2],
    async (group, options) => {
      calls.push({
        indices: group.map((entry) => entry.index),
        isolate: options?.isolateOnPreCommitFailure === true,
      });
    },
  );
  expect(calls).toEqual([
    { indices: [2, 3], isolate: true },
    { indices: [4], isolate: false },
    { indices: [0, 1], isolate: true },
  ]);
});

it("separates same-depth targets when one lists another in expectedSidebarAncestors", async () => {
  const middle = target(0, "main", 1);
  const leaf = target(1, "main", 1);
  leaf.fullPatch.expectedSidebarAncestors = [
    {
      key: middle.canonicalKey,
      agentId: "main",
      expectedSessionId: "middle",
      expectedSidebarRoot: false,
      expectedCategory: null,
    },
  ];
  const calls: number[][] = [];
  await runSessionPatchGroups([middle, leaf], async (group) => {
    calls.push(group.map((entry) => entry.index));
  });
  expect(calls).toEqual([[1], [0]]);
});
