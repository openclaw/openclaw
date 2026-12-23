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

it("isolates guarded archives in the same store", async () => {
  const targets = [target(0, "main"), target(1, "main")];
  for (const item of targets) {
    item.fullPatch.requireIdle = true;
  }
  const groups: number[][] = [];
  await runSessionPatchGroups(targets, async (group) => {
    groups.push(group.map((item) => item.index));
  });
  expect(groups).toEqual([[0], [1]]);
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
