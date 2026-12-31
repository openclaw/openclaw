import { afterEach, expect, test } from "vitest";
import {
  createExecRequestOwner,
  forkExecRequestProcess,
  readExecRequestOwners,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";

afterEach(() => resetProcessRegistryForTests());

const target = { sessionKey: "agent:main:orders", agentId: "main", sessionId: "chat" };

test.each([
  { stop: "a later reply's Stop", options: undefined, stopsMoved: false },
  { stop: "access loss", options: { includeIndependentServices: true }, stopsMoved: true },
])("$stop stops a moved command from a shared turn: $stopsMoved", ({ options, stopsMoved }) => {
  const turn = createExecRequestOwner({ ...target, runId: "workflow-run" });
  const command = (id: string) => {
    const session = Object.assign(
      createProcessSessionFixture({ id, backgrounded: true }),
      target,
      withExecRequestOwners({}, [turn]),
    );
    addSession(session);
    return session;
  };
  command("dev-server");
  const moved = Object.assign(command("orders"), { request: { label: "Which orders are late?" } });
  forkExecRequestProcess(moved, readExecRequestOwners(moved));
  const [movedOwner] = readExecRequestOwners(moved) ?? [];

  const cancellation = captureExecRequestCancellation(target, () => true, options);
  expect(cancellation.cancel()).toBe(true);
  expect(turn.signal.aborted).toBe(true);
  expect(movedOwner?.signal.aborted).toBe(stopsMoved);
});
