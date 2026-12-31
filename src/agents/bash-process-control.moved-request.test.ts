import { afterEach, expect, test, vi } from "vitest";
import {
  createExecRequestOwner,
  forkExecRequestProcess,
  holdExecRequestOwners,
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

test.each([
  { stop: "a later reply's Stop", options: undefined, withholdsMoved: false },
  { stop: "access loss", options: { includeIndependentServices: true }, withholdsMoved: true },
])(
  "$stop withholds a moved command's waiting result: $withholdsMoved",
  async ({ options, withholdsMoved }) => {
    const turn = createExecRequestOwner({ ...target, runId: "workflow-run" });
    const moved = forkExecRequestProcess({}, [turn]) ?? [];
    const withholdTurn = vi.fn(async () => {});
    const withholdMoved = vi.fn(async () => {});
    const releases = [
      holdExecRequestOwners([turn], withholdTurn),
      holdExecRequestOwners(moved, withholdMoved),
    ];
    try {
      const cancellation = captureExecRequestCancellation(target, () => true, options);
      expect(cancellation.cancel()).toBe(true);
      await cancellation.settle();
      expect(withholdTurn).toHaveBeenCalledOnce();
      expect(withholdMoved).toHaveBeenCalledTimes(withholdsMoved ? 1 : 0);
    } finally {
      for (const release of releases) {
        release();
      }
    }
  },
);
