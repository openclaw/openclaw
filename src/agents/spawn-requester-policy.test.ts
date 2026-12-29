import { expect, it } from "vitest";
import {
  describeSpawnWorkspaceForTurn,
  resolveSpawnWorkspacePolicy,
} from "./spawn-requester-policy.js";

it("advertises the inherited workspace only for the restricted turn with spawn available", () => {
  for (const source of [undefined, "sender", undefined] as const) {
    const policy = resolveSpawnWorkspacePolicy(source);
    const fragments = describeSpawnWorkspaceForTurn(policy, true);
    if (source === "sender") {
      expect(fragments).toEqual([
        {
          kind: "runtime-instruction",
          purpose: "spawn-workspace",
          text: expect.stringContaining("Omit cwd, projectId, worktree"),
        },
      ]);
    } else {
      expect(fragments).toEqual([]);
    }
    expect(describeSpawnWorkspaceForTurn(policy, false)).toEqual([]);
  }
});
