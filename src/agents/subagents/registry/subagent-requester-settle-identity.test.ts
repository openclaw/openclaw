import { expect, it } from "vitest";
import { isRequesterSettleDeliveryClosed } from "../announce/subagent-announce.requester-settle-state.js";
import {
  makeSettledChild,
  REQUESTER,
} from "../announce/subagent-announce.requester-settle-wake.test-support.js";
import {
  isRequesterSettleWakeForRun,
  resolveCurrentRequesterSettleWakeBatch,
  sameRequesterSettleBatch,
} from "./subagent-requester-settle-identity.js";
import { copySubagentRunRuntimeOwner } from "./subagent-run-generation.js";

const identity = {
  requesterSessionKey: REQUESTER,
  requesterAgentId: "main",
  batchRunIds: ["run-b"],
  rearmGeneration: 1,
};
const { batchRunIds, rearmGeneration: generation } = identity;
const retryId = "announce:requester-settle:main:agent:main:main:run-b:yield-1:retry-1";
type Child = ReturnType<typeof makeSettledChild>;
function child(
  overrides: Partial<Child>,
  wakeOverrides: Partial<NonNullable<Child["requesterSettleWake"]>>,
) {
  return makeSettledChild({
    runId: "run-b",
    requesterAgentId: "main",
    ...overrides,
    requesterSettleWake: {
      status: "pending",
      attemptCount: 0,
      batchRunIds,
      rearmGeneration: generation,
      ...wakeOverrides,
    },
  });
}
function recognizes(entry: Child, runId: string, members = [entry]) {
  return isRequesterSettleWakeForRun({
    ...identity,
    entry,
    runId,
    runsById: new Map(members.map((member) => [member.runId, member])),
  });
}

it.each([
  ["deliverable", undefined, false, false, true],
  ["private", "parent", false, false, false],
  ["yielded private", "parent", false, true, true],
  ["paused private", "parent", true, false, true],
] as const)(
  "recognizes the persisted admitted retry for %s custody",
  (_name, completionTarget, pause, yielded, matched) => {
    const entry = child(
      { completionTarget, pauseReason: pause ? "sessions_yield" : undefined },
      {
        status: "dispatching",
        attemptCount: 2,
        pauseNotice: pause ? { acknowledgment: "Waiting for direction" } : undefined,
        yieldedFinalDeliverable: yielded || undefined,
      },
    );
    const persistedRunId = pause
      ? "announce:requester-settle:main:agent:main:main:run-b:yield-1:pause:retry-1"
      : retryId;
    const matches = (runId: string) => recognizes(entry, runId);
    const originalRunId = persistedRunId.replace(":retry-1", "");
    const nextRunId = persistedRunId.replace(":retry-1", ":retry-2");
    const observed = () => [persistedRunId, nextRunId, originalRunId].map(matches);
    entry.requesterSettleWake!.attemptCount = 0;
    expect(matches(originalRunId)).toBe(true);
    entry.requesterSettleWake!.attemptCount = 2;
    expect(observed()).toEqual([matched, false, !matched]);
    entry.requesterSettleWake!.status = "pending";
    expect(matches(persistedRunId)).toBe(matched);
    entry.requesterSettleWake!.nextAttemptAt = 30_000;
    expect([matches(persistedRunId), matches(nextRunId)]).toEqual([matched, false]);
    entry.requesterSettleWake!.status = "dispatching";
    entry.requesterSettleWake!.nextAttemptAt = undefined;
    entry.requesterSettleWake!.attemptCount = 3;
    expect(observed()).toEqual([false, matched, !matched]);
    entry.requesterSettleWake!.rearmGeneration = 2;
    expect(matches(nextRunId)).toBe(false);
  },
);

it.each([
  ["requester", { requesterSessionKey: "other" }, 1],
  ["agent", { requesterAgentId: "other" }, 1],
  ["store", { requesterStorePath: "/synthetic/other.sqlite" }, 1],
  ["generation", {}, 2],
] as const)(
  "excludes a frozen member rebound to another %s",
  (_difference, binding, rearmGeneration) => {
    const entry = child(
      { requesterStorePath: "/synthetic/requester.sqlite" },
      { batchRunIds: ["run-b", "run-other"] },
    );
    const other = makeSettledChild({
      ...entry,
      runId: "run-other",
      ...binding,
      requesterSettleWake: { ...entry.requesterSettleWake!, rearmGeneration },
    });
    expect(recognizes(entry, retryId.replace(":retry-1", ""), [entry, other])).toBe(true);
  },
);

function resolveWake(observed: Child[], currentRuns: Child[]) {
  return resolveCurrentRequesterSettleWakeBatch({
    observed,
    currentRuns,
    rearmGeneration: generation,
    pause: false,
    isClaimedByLiveRequesterTurn: () => false,
  });
}

it("reads the current runs once for a settled wave in reverse order", () => {
  const observed = Array.from({ length: 32 }, (_, i) => child({ runId: `child-${i}` }, {}));
  const current = observed.map((entry) => copySubagentRunRuntimeOwner(entry, { ...entry }));
  let reads = 0;
  const reversed = new Proxy(current.toReversed(), {
    get(rows, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        reads++;
      }
      return Reflect.get(rows, key, receiver);
    },
  });
  const batch = resolveWake(observed, reversed);
  expect(batch).toHaveLength(current.length);
  expect(batch?.every((entry, i) => entry === current[i])).toBe(true);
  expect(reads).toBeLessThanOrEqual(current.length);
});

it("keeps the first current owner and rejects a replacement with identical fields", () => {
  const entry = child({}, {});
  const peer = child({ runId: "peer" }, {});
  const stale = copySubagentRunRuntimeOwner(entry, { ...entry, generation: 3 });
  const first = copySubagentRunRuntimeOwner(entry, { ...entry });
  const duplicate = copySubagentRunRuntimeOwner(entry, { ...entry });
  const observed = [entry, peer];
  expect(resolveWake(observed, [stale, first, duplicate, peer])?.[0]).toBe(first);
  expect(resolveWake(observed, [stale, { ...entry }, peer])).toBeUndefined();
});

it("recognizes a queued owner after its run ID changes in either batch", () => {
  const queued = child({ collect: true }, {});
  const peer = child({ runId: "peer" }, {});
  const active = copySubagentRunRuntimeOwner(queued, {
    ...queued,
    runId: "active",
    swarmRunId: queued.runId,
  });
  expect(sameRequesterSettleBatch([queued, peer], [peer, active])).toBe(true);
  expect(sameRequesterSettleBatch([active, peer], [peer, queued])).toBe(true);
  expect(sameRequesterSettleBatch([queued, peer], [peer, { ...active }])).toBe(false);
});

it("skips the requester run list when the requester decides delivery", () => {
  const entry = child({}, {});
  const params = {
    requesterRun: undefined,
    currentRequester: undefined,
    readRequesterRuns: (): Child[] => {
      throw new Error("Unexpected requester lookup");
    },
    batch: [entry],
    requesterYieldBatch: true,
  };
  expect(isRequesterSettleDeliveryClosed(params)).toBe(false);
  expect(
    isRequesterSettleDeliveryClosed({
      ...params,
      requesterYieldBatch: false,
      currentRequester: child({ suppressCompletionDelivery: true }, {}),
    }),
  ).toBe(true);
});
