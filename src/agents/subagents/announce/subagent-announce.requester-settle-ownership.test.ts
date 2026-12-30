import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { publishSystemEventStoreResolver } from "../../../infra/system-event-ownership.js";
import type { SessionControllerInput } from "../../../sessions/session-controller.contracts.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox-source.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { settleRequesterTurnAfterSessionSpawns } from "../registry/subagent-registry-requester-yield.js";
import {
  createRequesterInitialTransferFixture,
  markRequesterTurnYieldedWithAuthority,
} from "../registry/subagent-registry-requester-yield.test-support.js";
import type {
  RequesterSettleWakeState,
  SubagentRunRecord,
} from "../registry/subagent-registry.types.js";
import { holdLiveRequesterTurns } from "../registry/subagent-requester-turn-liveness.test-support.js";
import { copySubagentRunRuntimeOwner } from "../registry/subagent-run-generation.js";
import {
  prepareSubagentTaskLaunch,
  registerSubagentTask,
  resolveSubagentTaskExecution,
} from "../registry/subagent-task-capacity.js";
import * as deliveryRuntime from "./subagent-announce-delivery.runtime.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";
import * as announceOutput from "./subagent-announce-output.js";
import {
  makeSettledChild as makeChild,
  publishWakeTransition,
} from "./subagent-announce.requester-settle-wake.test-support.js";

// mock-isolation: Ownership races supply settled descendants without opening session stores.
vi.mock("./subagent-announce.requester-settle-descendants.js", () => ({
  createRequesterDescendantReader: () => async () => ({ unsettled: false, active: 0 }),
}));

const { registryRuntimeMock, deliverSpy } = vi.hoisted(() => ({
  registryRuntimeMock: {
    listSubagentRunsForRequester: vi.fn<() => SubagentRunRecord[]>(() => []),
    getLatestSubagentRunByChildSessionKey: vi.fn(() => undefined),
    getLatestLiveSubagentRunByChildSessionKey: vi.fn<
      (
        sessionKey: string,
        predicate?: (entry: SubagentRunRecord) => boolean,
        childAgentId?: string,
      ) => SubagentRunRecord | undefined
    >(() => undefined),
  },
  deliverSpy: vi.fn<(params: Record<string, unknown>) => Promise<SubagentAnnounceDeliveryResult>>(),
}));

vi.mock("../../../config/config.js", () => ({ getRuntimeConfig: () => ({}) }));
vi.mock("../registry/subagent-registry-read.js", () => registryRuntimeMock);
// mock-isolation: This fixture controls requester depth without a session database.
vi.mock("../spawn/subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
  getSubagentDepthFromSessionStoreInWorker: async () => 0,
}));
// mock-isolation: Ownership races hold the fixture delivery receipt and requester identity without real delivery or database reads.
vi.mock("./subagent-announce-delivery.js", () => ({
  deliverSubagentAnnouncement: (params: Record<string, unknown>) => deliverSpy(params),
  loadRequesterSessionEntry: () => ({
    entry: { sessionId: "sess-main" },
    canonicalKey: "agent:main:main",
    cfg: {},
    agentId: "main",
    storePath: "/synthetic/requester-settle.sqlite",
  }),
}));

import { maybeWakeRequesterAfterAllChildrenSettled } from "./subagent-announce.requester-settle-wake.js";

const REQUESTER = "agent:main:main";
const readChildCompletionFindings = announceOutput.readChildCompletionFindings;

function makeSettledChild(
  overrides: Parameters<typeof makeChild>[0],
  wake: Partial<RequesterSettleWakeState> = {},
) {
  return makeChild({
    runId: "run-b",
    ...overrides,
    requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 1, ...wake },
  });
}

function completeBatch(batch: readonly SubagentRunRecord[], rearmGeneration?: number): void {
  for (const entry of batch) {
    if (entry.requesterSettleWake?.rearmGeneration === rearmGeneration) {
      entry.requesterSettleWake = undefined;
    }
  }
}

function holdDelivery() {
  const admitted = createDeferred();
  const execute = createDeferred();
  const startedTurns: string[] = [];
  deliverSpy.mockImplementationOnce(async (params) => {
    admitted.resolve();
    await execute.promise;
    const allowed = params.isSourceSessionEffectsAllowed;
    if (typeof allowed === "function" && !allowed()) {
      return { delivered: false, path: "none", reason: "source_owner_changed" };
    }
    startedTurns.push(REQUESTER);
    return { delivered: true, path: "direct" };
  });
  return { admitted, execute, startedTurns };
}

function wakeParams() {
  const settledEntry = registryRuntimeMock
    .listSubagentRunsForRequester()
    .find((entry) => entry.runId === "run-b");
  if (!settledEntry) {
    throw new Error("The control requires its registered run-b fixture.");
  }
  return {
    requesterSessionKey: REQUESTER,
    settledEntry,
    completeBatch,
    transitionBatch: publishWakeTransition,
    isSourceCurrent: () => true,
  };
}

function requesterFixture(children: SubagentRunRecord[], requesterTurnRunId: string) {
  const runs = new Map(children.map((child) => [child.runId, child]));
  registryRuntimeMock.listSubagentRunsForRequester.mockImplementation(() => [...runs.values()]);
  return {
    runs,
    requesterTurn: holdLiveRequesterTurns(requesterTurnRunId),
    requester: {
      requesterSessionKey: REQUESTER,
      requesterTurnRunId,
      runs,
      transfer: createRequesterInitialTransferFixture(runs, vi.fn()),
    },
  };
}

function settleChildren(
  requester: ReturnType<typeof requesterFixture>["requester"],
  children: SubagentRunRecord[],
  requesterYielded: boolean,
) {
  return settleRequesterTurnAfterSessionSpawns({
    ...requester,
    requesterYielded,
    acceptedSessionSpawns: children.map(({ runId, childSessionKey }) => ({
      runId,
      childSessionKey,
      expectsCompletionMessage: true,
    })),
    schedule: vi.fn(),
  });
}

beforeEach(() => {
  vi.spyOn(deliveryRuntime, "captureRequesterSessionEntryCurrent").mockResolvedValue({
    readCurrent: () => ({ sessionId: "sess-main" }),
    release() {},
  });
  vi.spyOn(announceOutput, "readChildCompletionFindings").mockImplementation((children) =>
    readChildCompletionFindings(children, (runId) =>
      registryRuntimeMock.listSubagentRunsForRequester().find((entry) => entry.runId === runId),
    ),
  );
  registryRuntimeMock.listSubagentRunsForRequester.mockReset().mockReturnValue([]);
  registryRuntimeMock.getLatestLiveSubagentRunByChildSessionKey
    .mockReset()
    .mockReturnValue(undefined);
  deliverSpy.mockReset().mockResolvedValue({ delivered: true, path: "direct" });
});
afterEach(() => {
  vi.mocked(deliveryRuntime.captureRequesterSessionEntryCurrent).mockRestore();
  vi.mocked(announceOutput.readChildCompletionFindings).mockRestore();
  publishSystemEventStoreResolver(undefined);
});

it("holds an adopted child's old wake until its current requester turn yields", async () => {
  const requesterTurnRunId = "watched-steer-requester";
  const child = makeSettledChild({
    requesterTurnRunId,
    delivery: { status: "pending" },
    completion: { required: true, resultText: "watched steer result" },
  });
  const quietChild = makeSettledChild({
    runId: "run-a",
    requesterTurnRunId: "quiet-cancellation-owner",
    expectsCompletionMessage: false,
    completion: { required: false },
    delivery: { status: "not_required" },
  });
  const oldWake = structuredClone(child.requesterSettleWake);
  const { runs, requesterTurn, requester } = requesterFixture(
    [quietChild, child],
    requesterTurnRunId,
  );
  expect(
    await maybeWakeRequesterAfterAllChildrenSettled({ ...wakeParams(), settledEntry: quietChild }),
  ).toBe(false);
  expect(deliverSpy).not.toHaveBeenCalled();
  expect(child.requesterSettleWake).toEqual(oldWake);

  expect(await markRequesterTurnYieldedWithAuthority(requester)).toBe(1);
  expect(await settleChildren(requester, [child], true)).toBe(true);
  requesterTurn.end(requesterTurnRunId);
  const published = runs.get(child.runId)!;
  expect(published).toMatchObject({
    requesterSettleWake: { rearmGeneration: 2 },
    requesterTurnRunId: undefined,
  });
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([
    quietChild,
    copySubagentRunRuntimeOwner(published, { ...published }),
  ]);
  expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(true);
  expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
  expect(deliverSpy).toHaveBeenCalledOnce();
  expect(quietChild.requesterTurnRunId).toBe("quiet-cancellation-owner");
});

it.each([
  [false, true],
  [false, false],
  [true, true],
  [true, false],
])(
  "does not repeat consumed results (yielded=%s, allDelivered=%s)",
  async (yielded, allDelivered) => {
    const requesterTurnRunId = `announce:requester-settle:main:${REQUESTER}:earlier-child:yield-1`;
    const children = ["run-a", "run-b"].map((runId, index) =>
      makeChild({
        runId,
        requesterTurnRunId,
        delivery: { status: index === 0 || allDelivered ? "delivered" : "pending" },
        completion: { required: true, resultText: `retry result ${index}` },
      }),
    );
    const { runs, requesterTurn, requester } = requesterFixture(children, requesterTurnRunId);
    try {
      expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
      expect(deliverSpy).not.toHaveBeenCalled();
      if (yielded) {
        expect(await markRequesterTurnYieldedWithAuthority(requester)).toBe(2);
      }
      expect(await settleChildren(requester, children, yielded)).toBe(true);
    } finally {
      requesterTurn.end(requesterTurnRunId);
      requesterTurn.restore();
    }
    for (const [runId, child] of runs) {
      runs.set(runId, copySubagentRunRuntimeOwner(child, { ...child }));
    }

    const continuationOwed = yielded || !allDelivered;
    expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(continuationOwed);
    expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
    expect(deliverSpy).toHaveBeenCalledTimes(continuationOwed ? 1 : 0);
    if (continuationOwed) {
      const call = deliverSpy.mock.calls[0]![0];
      expect(call.sourceTool).toBe("subagent_settle");
      expect(call.triggerMessage).not.toContain("retry result 0");
      expect(call.triggerMessage).toContain("Already delivered child results");
      if (allDelivered) {
        expect(call.triggerMessage).not.toContain("retry result 1");
        expect(call.triggerMessage).toContain("This turn covers only the results listed below");
      } else {
        expect(call.triggerMessage).toContain("retry result 1");
      }
    }
    expect([...runs.values()].every((child) => child.requesterSettleWake === undefined)).toBe(true);
  },
);

it("fences a queued requester wake when its runtime owner rearms it", async () => {
  const child = makeSettledChild({}, { requesterYieldBatch: true });
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);
  const { admitted, execute, startedTurns } = holdDelivery();
  const pending = maybeWakeRequesterAfterAllChildrenSettled(wakeParams());
  try {
    await awaitGateBeforeSettlement(
      admitted.promise,
      pending,
      "Requester delivery settled before reaching admission",
    );
    const current = copySubagentRunRuntimeOwner<SubagentRunRecord>(child, {
      ...child,
      requesterSettleWake: {
        ...child.requesterSettleWake!,
        requesterYieldBatch: true,
        rearmGeneration: 2,
      },
    });
    registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([current]);
    execute.resolve();
    expect(await pending).toBe(false);
    expect(startedTurns).toEqual([]);
    expect(current.requesterSettleWake).toMatchObject({ rearmGeneration: 2 });
    expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(true);
    expect(current.requesterSettleWake).toBeUndefined();
  } finally {
    execute.resolve();
    await pending;
  }
});

it("keeps source admission current when an admitted settle continuation replaces the latest paused requester run above an older paused run", async () => {
  const child = makeSettledChild({ requesterAgentId: "main" }, { requesterYieldBatch: true });
  const olderPaused: SubagentRunRecord = {
    ...child,
    runId: "requester-paused-older",
    taskRunId: "requester-paused-older",
    childSessionKey: REQUESTER,
    childAgentId: "main",
    requesterSessionKey: "agent:main:root",
    requesterAgentId: "main",
    generation: 4,
    pauseReason: "sessions_yield",
    requesterSettleWake: undefined,
  };
  const newerPaused: SubagentRunRecord = {
    ...olderPaused,
    runId: "requester-paused-newer",
    taskRunId: "requester-task",
    generation: 5,
    pauseReason: "sessions_yield",
  };
  let requesterRuns: SubagentRunRecord[] = [olderPaused, newerPaused];
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);
  registryRuntimeMock.getLatestLiveSubagentRunByChildSessionKey.mockImplementation(
    (sessionKey, predicate) => {
      const candidates = sessionKey === REQUESTER ? requesterRuns : [child];
      const matching = candidates.filter(
        (entry) => entry.childSessionKey === sessionKey && (!predicate || predicate(entry)),
      );
      return matching.toSorted((a, b) => (b.generation ?? 0) - (a.generation ?? 0))[0];
    },
  );
  let allowedAfterAdoption: boolean | undefined;
  let allowedAfterSupersedingPause: boolean | undefined;
  deliverSpy.mockImplementationOnce(async (params) => {
    const directIdempotencyKey = params.directIdempotencyKey as string;
    const admittedContinuation: SubagentRunRecord = {
      ...newerPaused,
      runId: directIdempotencyKey,
      taskRunId: "requester-task",
      generation: 6,
      pauseReason: undefined,
      execution: { status: "running", startedAt: Date.now() },
    };
    requesterRuns = [olderPaused, admittedContinuation];
    const allowed = params.isSourceSessionEffectsAllowed as () => boolean;
    allowedAfterAdoption = allowed();
    requesterRuns = [
      olderPaused,
      admittedContinuation,
      {
        ...olderPaused,
        runId: "requester-paused-superseding",
        taskRunId: "requester-paused-superseding",
        generation: 7,
        pauseReason: "sessions_yield",
      },
    ];
    allowedAfterSupersedingPause = allowed();
    requesterRuns = [olderPaused, admittedContinuation];
    return allowedAfterAdoption
      ? { delivered: true, path: "direct" }
      : { delivered: false, path: "none", reason: "source_owner_changed" };
  });

  const woken = await maybeWakeRequesterAfterAllChildrenSettled(wakeParams());
  expect(allowedAfterAdoption).toBe(true);
  expect(allowedAfterSupersedingPause).toBe(false);
  expect(woken).toBe(true);
});

it("releases requester currentness guards immediately on already-adopted retries and unadopted queued exits", async () => {
  let activeRetained = 0;
  vi.mocked(deliveryRuntime.captureRequesterSessionEntryCurrent).mockImplementation(async () => {
    activeRetained++;
    let released = false;
    return {
      readCurrent: () => ({ sessionId: "sess-main" }),
      release() {
        if (!released) {
          released = true;
          activeRetained--;
        }
      },
    };
  });

  const root = {
    sessionKey: "agent:main:dashboard:root",
    operationalRunInstance: { runId: "root", instanceId: "root" },
  };
  const parent = {
    sessionKey: REQUESTER,
    operationalRunInstance: { runId: "parent", instanceId: "parent" },
  };
  using launch = prepareSubagentTaskLaunch(1, root.sessionKey, root);
  launch?.bind("parent", REQUESTER, "sess-main");
  const previous = resolveSubagentTaskExecution(
    parent.operationalRunInstance,
    REQUESTER,
    "sess-main",
  );
  expect(previous).toBeDefined();
  const child = makeSettledChild(
    {
      controllerSessionKey: REQUESTER,
      delivery: { status: "pending" },
      completion: { required: true, resultText: "queued child result" },
    },
    { requesterYieldBatch: true, requesterRunId: "parent" },
  );
  using childLaunch = prepareSubagentTaskLaunch(1, REQUESTER, parent);
  childLaunch?.bind(child.runId, child.childSessionKey);
  subagentRuns.set(child.runId, child);
  registerSubagentTask(child);
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);

  let wakeRunId = "";
  const wakeBudget = (instanceId: string) =>
    resolveSubagentTaskExecution({ runId: wakeRunId, instanceId }, REQUESTER, "sess-main")
      ?.capacity;
  let adoptedInput: SessionControllerInput | undefined;
  deliverSpy.mockImplementationOnce(async (params) => {
    wakeRunId = String(params.directIdempotencyKey);
    const input = params.controllerInput as SessionControllerInput | undefined;
    if (input) {
      input.custody.rpcAdopted = true;
      adoptedInput = input;
    }
    return { delivered: false, path: "queued", reason: "requester_turn_pending" };
  });

  let unadoptedInput: SessionControllerInput | undefined;
  try {
    expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
    const retainedAfterInitial = activeRetained;
    expect(retainedAfterInitial).toBeGreaterThan(0);

    for (let i = 0; i < 3; i++) {
      expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
      expect(wakeBudget("before-retirement-" + i)).toBe(previous?.capacity);
    }
    expect(activeRetained).toBe(retainedAfterInitial);
    expect(deliverSpy).toHaveBeenCalledOnce();

    expect(adoptedInput).toBeDefined();
    expect(wakeBudget("admitted")).toBe(previous?.capacity);
    retireSessionControllerInput(adoptedInput!);
    await Promise.resolve();
    expect(activeRetained).toBe(0);
    expect(wakeBudget("late")).toBeUndefined();

    deliverSpy.mockImplementationOnce(async (params) => {
      unadoptedInput = params.controllerInput as SessionControllerInput | undefined;
      return { delivered: false, path: "queued", reason: "requester_turn_pending" };
    });
    expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(false);
    expect(deliverSpy).toHaveBeenCalledTimes(2);
    expect(unadoptedInput).toBeDefined();
    expect(unadoptedInput?.custody.rpcAdopted).toBeFalsy();
    expect(wakeBudget("abandoned")).toBeUndefined();
    expect(activeRetained).toBe(0);
  } finally {
    subagentRuns.delete(child.runId);
    if (adoptedInput) {
      retireSessionControllerInput(adoptedInput);
    }
    if (unadoptedInput) {
      retireSessionControllerInput(unadoptedInput);
    }
  }
});
