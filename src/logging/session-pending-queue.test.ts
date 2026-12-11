import { expect, it, vi } from "vitest";
import { enqueueCommandInLane, setCommandLaneConcurrency } from "../process/command-queue.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { readPendingQueueHealth } from "./session-pending-queue.js";

it("combines mailbox waits with the oldest FIFO head, not the highest-priority head", async () => {
  const lane = "health-fixture";
  const now = vi.spyOn(performance, "now").mockReturnValue(100.75);
  setCommandLaneConcurrency(lane, 0);
  const older = enqueueCommandInLane(lane, async () => {}, { priority: "background" });
  now.mockReturnValue(150.4);
  const input = reserveSessionControllerSource("agent:test:health", {
    policy: { mode: "followup" },
  });
  now.mockReturnValue(175);
  const newer = enqueueCommandInLane(lane, async () => {}, { priority: "foreground" });
  try {
    now.mockReturnValue(200.9);
    expect(readPendingQueueHealth()).toEqual({ depth: 3, maxWaitMs: 100 });
    setCommandLaneConcurrency(lane, 1);
    await Promise.all([older, newer]);
    expect(readPendingQueueHealth()).toEqual({ depth: 1, maxWaitMs: 50 });
  } finally {
    setCommandLaneConcurrency(lane, 1);
    retireSessionControllerInput(input);
    await input.settlement.promise;
    now.mockRestore();
  }
  expect(readPendingQueueHealth()).toEqual({ depth: 0, maxWaitMs: 0 });
});
