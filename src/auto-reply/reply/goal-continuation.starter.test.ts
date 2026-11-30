import { expect, it } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { readGoalStarter, recordGoalStarter } from "./goal-continuation-return.js";

it("keeps a running Goal's starter when its turn starts a successor, with or without a person", () => {
  const goal = (goalId: string) => ({ sessionKey: "agent:main:starter-map", goalId });
  const carol = createAdmittedRunOperatorAuthority({
    profileId: "carol",
    scopes: [],
    assertCurrent() {},
  });
  recordGoalStarter(goal("goal-1"), carol);
  recordGoalStarter(goal("goal-2"), undefined);
  expect(readGoalStarter(goal("goal-1"))).toBe(carol);
  expect(readGoalStarter(goal("goal-2"))).toBeUndefined();
});
