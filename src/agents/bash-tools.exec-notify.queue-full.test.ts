import { afterEach, expect, it, vi } from "vitest";
import { createExecRequestOwner, withExecRequestOwners } from "../infra/exec-request-context.js";
import {
  enqueueSystemEvent,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "./bash-tools.exec-notify.js";

afterEach(() => {
  resetSystemEventsForTest();
  resetProcessRegistryForTests();
});

it("lets Stop withdraw an exit parked behind a full queue after its turn ended", () => {
  const sessionKey = "agent:main:dashboard:parked-stop";
  const owner = createExecRequestOwner({ runId: "run-ended", sessionKey, agentId: "main" });
  const removal = vi.fn(() => true);
  const session = withExecRequestOwners(
    createProcessSessionFixture({ id: "parked-stop", backgrounded: true }),
    [owner],
  );
  Object.assign(session, { sessionKey, exited: true, notifyOnExitRemoval: removal });
  addSession(session);

  const cancellation = captureExecRequestCancellation({ runId: "run-ended", sessionKey });
  // Stop withdraws the parked exit synchronously; settling waits on a real process.
  expect(cancellation.cancel()).toBe(true);
  expect(removal).toHaveBeenCalledOnce();
});

it("keeps a hidden-subagent completion on process poll when the session queue is full", async () => {
  const sessionKey = "agent:main:subagent:queue-full";
  for (let index = 0; index < 20; index++) {
    enqueueSystemEvent(`Exec completed ${index}`, { sessionKey, contextKey: `exec:${index}` });
  }
  const process = createProcessSessionFixture({ id: "queue-full", backgrounded: true });
  Object.assign(process, { sessionKey, notifyOnExit: true, exitCode: 1 });

  await expect(maybeNotifyOnExit(process, "failed", true)).resolves.toBeUndefined();
  expect(peekSystemEvents(sessionKey)).toHaveLength(20);
  expect(process.notifyOnExitRemoval).toBeUndefined();
});
