import { expect, it } from "vitest";
import { inheritSessionEventToolPolicy } from "./session-event-policy-inheritance.js";

const sessionKey = "agent:main:main";
const eligibleCaller = {
  agentId: "main",
  sessionKey,
  sessionEventToolsAllow: ["read", "exec"],
  sessionEventSteerEligible: true as const,
};
const restrictedCaller = { agentId: "main", sessionKey, sessionEventToolsAllow: ["read"] };
const wrapper = { agentId: "main", sessionKey };

const eligible = (
  identity: Parameters<typeof inheritSessionEventToolPolicy>[0],
  owner?: Parameters<typeof inheritSessionEventToolPolicy>[1],
) => inheritSessionEventToolPolicy(identity, owner).sessionEventSteerEligible;

it("keeps steering eligibility only when every policy layer attests it", () => {
  expect(eligible(eligibleCaller)).toBe(true);
  expect(eligible(wrapper, eligibleCaller)).toBe(true);
  expect(eligible(eligibleCaller, eligibleCaller)).toBe(true);
  expect(eligible(wrapper)).toBeUndefined();
  expect(eligible(restrictedCaller)).toBeUndefined();
  expect(eligible(eligibleCaller, restrictedCaller)).toBeUndefined();
  expect(eligible(restrictedCaller, eligibleCaller)).toBeUndefined();
  expect(eligible(wrapper, restrictedCaller)).toBeUndefined();
  const otherSession = { ...eligibleCaller, sessionKey: "agent:main:other" };
  expect(eligible(eligibleCaller, otherSession)).toBeUndefined();
});
