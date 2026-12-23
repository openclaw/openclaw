import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { readGoalStarter, recordGoalStarter } from "./goal-continuation.js";

it("keeps a Goal's first starter when a later turn records another person", () => {
  const goal = (goalId: string) => ({ sessionKey: "agent:main:starter-map", goalId });
  const carol = createTestOperatorAuthority({ profileId: "carol", scopes: [] });
  const dave = createTestOperatorAuthority({ profileId: "dave", scopes: [] });
  recordGoalStarter(goal("goal-1"), carol);
  recordGoalStarter(goal("goal-1"), dave);
  recordGoalStarter(goal("goal-2"), undefined);
  expect(readGoalStarter(goal("goal-1"))).toBe(carol);
  expect(readGoalStarter(goal("goal-2"))).toBeUndefined();
});
