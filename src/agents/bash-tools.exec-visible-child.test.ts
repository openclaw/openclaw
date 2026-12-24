import { expect, it, vi } from "vitest";
import { addSession, deleteSession, markCancellationRequested } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { listYieldAwaitableExecs, prepareExecExitNotification } from "./bash-tools.exec-notify.js";
import { describeExitWake, buildBackgroundExecFollowUp } from "./bash-tools.exec-output.js";
import { createSubagentRunRecord } from "./subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";

// mock-isolation: pin the captured destination without opening a session store.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: async () => ({ sessionId: "visible", generation: "original" }),
}));

it("only advises yielding while the visible child owes its parent a reply", async ({
  onTestFinished,
}) => {
  const chat = { agentId: "main", sessionKey: "agent:main:dashboard:visible-waiter" };
  const session = createProcessSessionFixture({ id: "visible-exec", backgrounded: true });
  Object.assign(session, chat);
  const runId = "visible-run";
  onTestFinished(() => {
    subagentRuns.delete(runId);
    deleteSession(session.id);
  });
  addSession(session);
  await prepareExecExitNotification(session, false, true);
  const setChild = (childAgentId: string, expectsCompletionMessage: boolean, endedAt?: number) =>
    subagentRuns.set(
      runId,
      createSubagentRunRecord({
        runId,
        childSessionKey: chat.sessionKey,
        childAgentId,
        expectsCompletionMessage,
        startedAt: 1,
        endedAt,
      }),
    );
  expect(describeExitWake(session)).toContain("end this turn");
  setChild("other", true);
  expect(describeExitWake(session)).toContain("end this turn");
  setChild("main", false);
  expect(describeExitWake(session)).toContain("end this turn");
  setChild("main", true);
  expect(buildBackgroundExecFollowUp(session, undefined, [])).toContain("call sessions_yield now");
  expect(listYieldAwaitableExecs(chat)).toContain(session);
  session.notifyOnExitEmptySuccess = false;
  expect(describeExitWake(session)).toBeUndefined();
  session.notifyOnExitEmptySuccess = true;
  setChild("main", true, 2);
  expect(describeExitWake(session)).toContain("end this turn");
  markCancellationRequested(session);
  expect(listYieldAwaitableExecs(chat)).not.toContain(session);
});
