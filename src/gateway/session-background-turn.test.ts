import { afterEach, expect, it } from "vitest";
import {
  resetSubagentRegistryForTests,
  seedSubagentRunForReadTest,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "../infra/agent-run-registry.js";
import { createChatRunState } from "./server-chat-state.js";
import { findBackgroundableTurn } from "./session-background-turn.js";

afterEach(() => {
  resetAgentRunRegistryForTest();
  return resetSubagentRegistryForTests({ persist: false });
});

it("moves a live chat request without skill activity and keeps the queued run identity", () => {
  const sessionKey = "agent:main:dashboard:a";
  registerAgentRunContext("running", {
    sessionKey,
    sessionId: "current",
    projectSessionActive: true,
    isControlUiVisible: true,
  });
  expect(findBackgroundableTurn({}, "dashboard:a", "running", "current")).toEqual({
    runId: "running",
    sessionKey,
  });
  expect(findBackgroundableTurn({}, "dashboard:a", "running", "previous")).toBeUndefined();
  expect(findBackgroundableTurn({}, "dashboard:a", "finished")).toBeUndefined();
  const runs = createChatRunState();
  runs.registry.add("running", { sessionKey, clientRunId: "queued" });
  expect(findBackgroundableTurn({}, "dashboard:a", " queued ", undefined, runs)).toBeUndefined();
  expect(findBackgroundableTurn({}, "dashboard:a", "queued", undefined, runs)).toMatchObject({
    runId: "queued",
    executionRunId: "running",
  });
});

it("does not take over another chat’s child or hidden work", () => {
  const sessionKey = "agent:main:dashboard:a";
  registerAgentRunContext("pre-dispatch", { sessionKey, projectSessionActive: true });
  expect(findBackgroundableTurn({}, sessionKey, "pre-dispatch")).toBeUndefined();
  registerAgentRunContext("hidden", {
    sessionKey,
    projectSessionActive: true,
    isControlUiVisible: false,
  });
  expect(findBackgroundableTurn({}, sessionKey, "hidden")).toBeUndefined();
  registerAgentRunContext("child", {
    sessionKey,
    projectSessionActive: true,
    isControlUiVisible: true,
  });
  seedSubagentRunForReadTest({
    runId: "child",
    childSessionKey: sessionKey,
    requesterSessionKey: "agent:main:dashboard:copy",
    requesterStorePath: "main-sessions",
    controllerStorePath: "main-sessions",
  });
  expect(findBackgroundableTurn({}, sessionKey, "child")).toBeUndefined();
});
