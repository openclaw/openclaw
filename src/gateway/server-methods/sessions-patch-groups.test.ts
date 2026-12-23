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

it("settles a targeted helper before its guarded parent even when only the parent has sidebar ancestors", async () => {
  const parent = target(0, "main", 1);
  const helper = target(1, "main");
  parent.fullPatch.requireIdle = helper.fullPatch.requireIdle = true;
  parent.archivePreparation!.drain.idleArchive = {
    targets: [parent, helper].map(({ canonicalKey, index }) => ({
      sessionKey: canonicalKey,
      sessionId: String(index),
    })),
  };
  const order: number[] = [];
  await runSessionPatchGroups([parent, helper], async (group) => {
    order.push(...group.map((item) => item.index));
  });
  expect(order).toEqual([1, 0]);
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
