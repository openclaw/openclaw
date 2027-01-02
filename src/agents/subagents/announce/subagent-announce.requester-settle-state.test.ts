import { describe, expect, it } from "vitest";
import type { RequesterSettleWakeState } from "../registry/subagent-registry.types.js";
import {
  personAwaitsSettleWakeReply,
  readSharedBatchState,
} from "./subagent-announce.requester-settle-state.js";
import { makeSettledChild } from "./subagent-announce.requester-settle-wake.test-support.js";

const yielded = (personAwaitsReply?: boolean): RequesterSettleWakeState => ({
  status: "pending",
  attemptCount: 0,
  requesterYieldBatch: true,
  rearmGeneration: 1,
  ...(personAwaitsReply === undefined ? {} : { personAwaitsReply }),
});
const plain: RequesterSettleWakeState = { status: "pending", attemptCount: 0 };

describe("whether a person is owed a settle wake's reply", () => {
  it.each([
    { name: "a yield a person is owed", states: [yielded(true)], owed: true },
    { name: "a yield only an agent is owed", states: [yielded(false)], owed: false },
    { name: "a yield saved before its owner was recorded", states: [yielded()], owed: true },
    { name: "a wake that did not follow a yield", states: [plain], owed: false },
    {
      name: "a private wake that consumes an older batch a person is owed",
      states: [yielded(false), yielded(true)],
      owed: true,
    },
    {
      name: "a private wake that consumes an older batch saved before the owner was recorded",
      states: [yielded(false), yielded()],
      owed: true,
    },
    {
      name: "a private wake that consumes an older private batch",
      states: [yielded(false), yielded(false)],
      owed: false,
    },
  ])("$name: $owed", ({ states, owed }) => {
    expect(personAwaitsSettleWakeReply(states)).toBe(owed);
  });

  it.each([
    { name: "a person's batch", wakes: [yielded(true)], stored: true },
    { name: "an agent's batch", wakes: [yielded(false)], stored: false },
    { name: "a batch saved before the owner was recorded", wakes: [yielded()], stored: true },
    {
      name: "a batch mixing an agent's and a person's run",
      wakes: [yielded(false), yielded(true)],
      stored: true,
    },
    { name: "a wake that did not follow a yield", wakes: [plain], stored: undefined },
  ])("keeps the owner when it rewrites $name: $stored", ({ wakes, stored }) => {
    const batch = wakes.map((requesterSettleWake, index) =>
      makeSettledChild({ runId: "run-" + String(index), requesterSettleWake }),
    );
    expect(readSharedBatchState(batch).personAwaitsReply).toBe(stored);
  });
});
