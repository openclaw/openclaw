import { expect, it } from "vitest";
import {
  isSessionEventSteerEligible,
  promptToolsAllowRestrictsTools,
} from "./tool-policy-scope.js";

type EligibilityInput = Parameters<typeof isSessionEventSteerEligible>[0];

const ordinary: EligibilityInput = {
  scheduled: false,
  policy: {
    requesterPolicySource: "current-request",
    groupPolicy: undefined,
    senderPolicy: undefined,
    inheritedToolPolicy: undefined,
    delegatedToolPolicy: undefined,
    runtimeToolPolicyForInheritance: undefined,
  },
};

it.for<[string, Partial<EligibilityInput>, boolean]>([
  ["ordinary turn", {}, true],
  ["wildcard run allowlist", { toolsAllow: ["*"] }, true],
  ["run allowlist cap", { toolsAllow: ["read"] }, false],
  ["empty run allowlist", { toolsAllow: [] }, false],
  ["disabled tools", { disableTools: true }, false],
  ["scheduled turn", { scheduled: true }, false],
  ["plugin tool grant", { runtimePluginToolGrant: { pluginId: "p", toolNames: ["x"] } }, false],
  ["swarm collector", { swarmCollector: true }, false],
])("%s", ([_name, overrides, expected]) => {
  expect(isSessionEventSteerEligible({ ...ordinary, ...overrides })).toBe(expected);
});

it.for<[string, Partial<EligibilityInput["policy"]>, boolean]>([
  ["restrictive group policy", { groupPolicy: { deny: ["exec"] } }, false],
  ["restrictive sender policy", { senderPolicy: { deny: ["exec"] } }, false],
  ["inherited run allowlist", { runtimeToolPolicyForInheritance: { allow: ["read"] } }, false],
  [
    "delegated policy",
    {
      delegatedToolPolicy: {
        requesterSessionKey: "agent:main:main",
        targetAgentId: "main",
        deny: [],
        requesterDeny: [],
      },
    },
    false,
  ],
  ["unrestricted completion handoff", { requesterPolicySource: "completion-handoff" }, false],
  ["persisted child policy", { requesterPolicySource: "persisted-child" }, false],
])("%s", ([_name, policy, expected]) => {
  expect(
    isSessionEventSteerEligible({ ...ordinary, policy: { ...ordinary.policy, ...policy } }),
  ).toBe(expected);
});

it.each<[name: string, toolsAllow: string[] | undefined, restricts: boolean]>([
  ["no prompt hook allowlist", undefined, false],
  ["wildcard prompt hook allowlist", ["*"], false],
  ["finite prompt hook allowlist", ["exec"], true],
  ["empty prompt hook allowlist", [], true],
])("treats a %s as narrowing: %s", (_name, toolsAllow, restricts) => {
  expect(promptToolsAllowRestrictsTools(toolsAllow)).toBe(restricts);
});
