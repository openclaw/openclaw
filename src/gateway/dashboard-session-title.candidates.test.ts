import { expect, it } from "vitest";
import { isDashboardSessionTitleCandidate } from "./dashboard-session-title.js";

it.each([
  ["agent:main:dashboard:chat-1", true],
  ["agent:main:ios-device-1", true],
  ["agent:main:node-host-1", true],
  ["agent:main:private:6f1c", false],
  ["agent:main:slack:direct:u1", false],
  ["agent:main:slack:direct:u1:thread:1700000000.000100", false],
  ["agent:main:subagent:child", false],
  ["agent:main:main", false],
])("limits model-generated titles to app chat keys (%s: %s)", (sessionKey, expected) => {
  expect(isDashboardSessionTitleCandidate({ sessionKey, userMessage: "launch plans" })).toBe(
    expected,
  );
});
