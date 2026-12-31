import { afterEach, expect, test } from "vitest";
import { createExecRequestOwner, withExecRequestOwners } from "../infra/exec-request-context.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";

afterEach(() => resetProcessRegistryForTests());

const target = { sessionKey: "agent:main:orders", agentId: "main", sessionId: "chat" };

function runningCommand(id: string, request?: { label: string }) {
  const owner = createExecRequestOwner({ ...target, runId: `run-${id}` });
  const session = Object.assign(
    createProcessSessionFixture({ id, backgrounded: true }),
    target,
    { request },
    withExecRequestOwners({}, [owner]),
  );
  addSession(session);
  return owner;
}

test.each([
  { stop: "a later reply's Stop", options: undefined, stopsMoved: false },
  { stop: "access loss", options: { includeIndependentServices: true }, stopsMoved: true },
])("$stop stops a moved command: $stopsMoved", ({ options, stopsMoved }) => {
  const background = runningCommand("import");
  const moved = runningCommand("orders", { label: "Which orders are late?" });
  const cancellation = captureExecRequestCancellation(target, () => true, options);
  expect(cancellation.cancel()).toBe(true);
  expect(background.signal.aborted).toBe(true);
  expect(moved.signal.aborted).toBe(stopsMoved);
});
