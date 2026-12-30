import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../infra/restart-recovery-errors.js";
import {
  beginGatewayRestartSignalAdmission,
  GatewayDrainingError,
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import {
  createReplyOperation,
  stopReplyOperationForRestart,
} from "../../sessions/session-controller.js";
import {
  holdSessionControllerSourceWithdrawal,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retargetSessionControllerSource,
  trackSessionControllerSourceWork,
  tryClaimSessionControllerTask,
} from "../../sessions/session-controller.mailbox.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../../state/agent-database-admission-error.js";
import {
  assertAgentDatabaseResourceAdmission,
  withAgentDatabaseCloseFence,
} from "../../state/openclaw-agent-db-resources.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  createDrainRecorder,
  installQueueRuntimeErrorSilencer,
  rejectQueuePreparation,
} from "./queue.test-helpers.js";
import { resetRecentQueuedMessageIdDedupe } from "./queue/recent-message-ids.test-support.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";

installQueueRuntimeErrorSilencer();
const defaults: QueueSettings = { mode: "followup", debounceMs: 0, cap: 50 };
let sequence = 0;
let key: string;
beforeEach(() => {
  resetGatewayWorkAdmission();
  key = `drain-restart-${++sequence}`;
});
afterEach(() => {
  vi.useRealTimers();
  clearFollowupQueue(key, "reset");
  resetGatewayWorkAdmission();
});
const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function enqueue(prompt: string, settings = defaults) {
  enqueueFollowupRun(key, createRun({ prompt }), settings);
}
const queuedState = () => getExistingFollowupQueue(key);
const waitForRoots = () => vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));

it.each(
  [
    { callback: "same", stillClosed: false },
    { callback: "fresh", stillClosed: false },
    { callback: "same", stillClosed: true },
    { callback: "fresh", stillClosed: true },
  ].flatMap((entry) =>
    (["database", "policy", "ingress"] as const).map((failure) => ({
      callback: entry.callback,
      stillClosed: entry.stillClosed,
      failure,
    })),
  ),
)(
  "honors a $callback callback's drain request after $failure refusal (still closed: $stillClosed)",
  async ({ callback, stillClosed, failure }) => {
    const unavailable =
      failure === "policy"
        ? new GatewayOperatorAccessUnavailableError()
        : failure === "ingress"
          ? new GatewayDispatchUnavailableError("chat.send", true)
          : new AgentDatabaseExecutionAdmissionClosedError("database is still closing");
    vi.useFakeTimers();
    const refused = createDeferred();
    const release = createDeferred();
    const delivered = vi.fn();
    let attempts = 0;
    const retry = async (run: FollowupRun) => {
      if (attempts > 2) {
        clearFollowupQueue(key, "reset");
        return;
      }
      if (stillClosed) {
        rejectQueuePreparation(run, unavailable);
      }
      delivered(run);
    };
    const runFollowup = async (run: FollowupRun) => {
      if (++attempts > 1) {
        return retry(run);
      }
      refused.resolve();
      await release.promise;
      rejectQueuePreparation(run, unavailable);
    };
    const queued = createRun({ prompt: "resume after the explicit wake" });
    try {
      enqueueFollowupRun(key, queued, defaults);
      scheduleFollowupDrain(key, runFollowup);
      await refused.promise;
      scheduleFollowupDrain(
        key,
        callback === "same"
          ? runFollowup
          : async (run) => {
              attempts += 1;
              await retry(run);
            },
      );
      release.resolve();
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toBe(2);
      if (stillClosed) {
        expect(delivered).not.toHaveBeenCalled();
        expect(queuedState()?.items).toEqual([queued]);
        expect(queuedState()?.draining).toBe(false);
      } else {
        expect(delivered).toHaveBeenCalledExactlyOnceWith(queued);
        expect(queuedState()).toBeUndefined();
      }
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  },
);

it.each(["policy", "ingress", "cleanup", "late cleanup", "overflow", "overflow cleanup"] as const)(
  "settles a returned claim after %s",
  async (kind) => {
    const unavailable =
      kind === "ingress"
        ? new GatewayDispatchUnavailableError("chat.send", true)
        : new GatewayOperatorAccessUnavailableError();
    const cleanup = new Error("independent source cleanup failed");
    const queued = createRun({ prompt: "withdraw after a transient refusal" });
    const attempted = createDeferred();
    const overflow = kind === "overflow" || kind === "overflow cleanup";
    const settings = overflow ? { ...defaults, cap: 1, dropPolicy: "old" as const } : defaults;
    enqueueFollowupRun(key, queued, settings);
    const input = queued.controllerInput!;
    scheduleFollowupDrain(key, async (run) => {
      input.custody.failure = kind === "cleanup" ? cleanup : unavailable;
      attempted.resolve();
      rejectQueuePreparation(run, unavailable);
    });
    await attempted.promise;
    await waitForRoots();
    expect(input.putBack).toBe(true);
    expect(input.custody.failure).toBe(kind === "cleanup" ? cleanup : unavailable);
    if (kind === "late cleanup" || kind === "overflow cleanup") {
      const work = createDeferred();
      trackSessionControllerSourceWork(input, work.promise);
      work.reject(cleanup);
      await expect(work.promise).rejects.toBe(cleanup);
    }
    if (overflow) {
      input.mailbox.stalled = false;
      input.mailbox.dispatchEnabled = false;
      const next = createRun({ prompt: "replacement" });
      expect(enqueueFollowupRun(key, next, settings, "none", undefined, false)).toBe(true);
      expect(queuedState()?.items.map((item) => item.prompt)).toEqual(["replacement"]);
      expect(input.custody.completed).toBe(true);
    } else {
      expect(holdSessionControllerSourceWithdrawal(input).commit("rpc")).toBe(true);
    }
    if (kind === "cleanup" || kind === "late cleanup" || kind === "overflow cleanup") {
      await expect(input.settlement.promise).rejects.toBe(cleanup);
    } else {
      await expect(input.settlement.promise).resolves.toBeUndefined();
    }
  },
);

it.each(["direct", "retargeted"] as const)(
  "restarts a queue that gave up on a %s new message, but not during a Gateway restart or a later turn",
  async (arrival) => {
    const refused = createDeferred();
    const running = createDeferred();
    const release = createDeferred();
    const calls: string[] = [];
    enqueue("first");
    enqueue("second");
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run.prompt);
      if (calls.length === 1) {
        refused.resolve();
        rejectQueuePreparation(run, new GatewayOperatorAccessUnavailableError());
      }
      if (calls.length === 2) {
        running.resolve();
        await release.promise;
      }
    });
    await refused.promise;
    await waitForRoots();
    await vi.waitFor(() => expect(queuedState()?.draining).toBe(false));
    const signal = beginGatewayRestartSignalAdmission();
    if (!signal) {
      throw new Error("expected restart-signal fence");
    }
    const destinationTarget =
      queuedState()?.items[0]?.controllerInput?.mailbox.owner.target ??
      captureSessionTarget({ storeScope: "session-controller", sessionKey: key });
    let temp = 0;
    const arrive = () => {
      if (arrival === "direct") {
        return reserveSessionControllerSource(key, { policy: defaults });
      }
      const input = reserveSessionControllerSource(`${key}:temp-${++temp}`, { policy: defaults });
      retargetSessionControllerSource(input, destinationTarget);
      return input;
    };
    const { mailbox } = arrive();
    await nextTurn();
    expect(calls).toEqual(["first"]);

    expect(signal.rollback()).toBe(true);
    await running.promise;
    arrive();
    expect(mailbox.dispatchEnabled).toBe(false);

    release.resolve();
    await vi.waitFor(() => expect(calls).toEqual(["first", "first", "second"]));
  },
);

it("parks queued input when database admission closes until a fresh drain is requested", async () => {
  vi.useFakeTimers();
  const target = { agentId: "main", path: "/synthetic/followup-drain/agent.sqlite" };
  const queued = createRun({ prompt: "retain for recovery" });
  const settled = vi.fn();
  queued.turnAdoptionLifecycle = { onAdopted: async () => {}, onSettled: settled };
  let attempts = 0;
  let closing = true;
  const runFollowup = async (run: FollowupRun) => {
    attempts += 1;
    if (closing && attempts > 1) {
      clearFollowupQueue(key, "reset");
    }
    try {
      assertAgentDatabaseResourceAdmission(target);
    } catch (error) {
      if (!(error instanceof AgentDatabaseExecutionAdmissionClosedError)) {
        throw error;
      }
      rejectQueuePreparation(run, error);
    }
  };
  try {
    await withAgentDatabaseCloseFence(target, async () => {
      enqueueFollowupRun(key, queued, defaults);
      scheduleFollowupDrain(key, runFollowup);
      await vi.advanceTimersByTimeAsync(250);

      expect(attempts).toBe(1);
      expect(queuedState()?.items).toEqual([queued]);
      expect(queuedState()?.draining).toBe(false);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(settled).not.toHaveBeenCalled();
    });
    closing = false;
    scheduleFollowupDrain(key, runFollowup);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(queuedState()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps debounce dormant and does not acquire a root after the queue is cleared", async () => {
  vi.useFakeTimers();
  const run = createRun({ prompt: "clear during debounce" });
  const execute = vi.fn(async () => {});
  enqueueFollowupRun(key, run, { ...defaults, debounceMs: 60_000 });
  scheduleFollowupDrain(key, execute);
  expect(getActiveGatewayRootWorkCount()).toBe(0);
  clearFollowupQueue(key, "reset");
  await run.controllerInput!.settlement.promise;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(execute).not.toHaveBeenCalled();
  expect(getActiveGatewayRootWorkCount()).toBe(0);
});

it("does not retain stale callbacks when scheduleFollowupDrain runs with an empty queue", async () => {
  const stale = createDrainRecorder();
  const fresh = createDrainRecorder();
  scheduleFollowupDrain(key, stale.runFollowup);
  enqueue("after-empty-schedule");
  await nextTurn();
  expect(stale.calls).toHaveLength(0);
  scheduleFollowupDrain(key, fresh.runFollowup);
  await fresh.done.promise;
  expect(stale.calls).toHaveLength(0);
  expect(fresh.calls.map((run) => run.prompt)).toEqual(["after-empty-schedule"]);
});

it("restarts an idle drain across distinct enqueue and drain module instances when enqueue refreshes the callback", async () => {
  const drainA = await importFreshModule<typeof import("./queue/drain.js")>(
    import.meta.url,
    "./queue/drain.js?scope=restart-a",
  );
  const enqueueB = await importFreshModule<typeof import("./queue/enqueue.js")>(
    import.meta.url,
    "./queue/enqueue.js?scope=restart-b",
  );
  const calls: FollowupRun[] = [];
  const firstProcessed = createDeferred();

  resetRecentQueuedMessageIdDedupe();

  try {
    const runFollowup = async (run: FollowupRun) => {
      calls.push(run);
      if (calls.length === 1) {
        firstProcessed.resolve();
      }
    };

    enqueueB.enqueueFollowupRun(key, createRun({ prompt: "before-idle" }), defaults);
    drainA.scheduleFollowupDrain(key, runFollowup);
    await firstProcessed.promise;

    await nextTurn();

    enqueueB.enqueueFollowupRun(
      key,
      createRun({ prompt: "after-idle" }),
      defaults,
      "message-id",
      runFollowup,
    );

    await vi.waitFor(
      () => {
        expect(calls).toHaveLength(2);
      },
      { timeout: 1_000 },
    );

    expect(calls.map((run) => run.prompt)).toEqual(["before-idle", "after-idle"]);
  } finally {
    clearFollowupQueue(key, "reset");

    resetRecentQueuedMessageIdDedupe();
  }
});

it.each(["open", "draining", "pending restart"] as const)(
  "does not retry a selected turn inside the mailbox after a draining error with %s admission",
  async (admission) => {
    const firstFailed = createDeferred();
    const abandoned = vi.fn();
    let attempts = 0;
    const source = createRun({ prompt: "queued during restart" });
    source.turnAdoptionLifecycle = { onAdopted: async () => {}, onAbandoned: abandoned };
    enqueueFollowupRun(key, source, defaults);
    scheduleFollowupDrain(key, async () => {
      if (++attempts !== 1) {
        return;
      }
      if (admission === "draining") {
        markGatewayRestartDraining();
      } else if (admission === "pending restart") {
        if (!beginGatewayRestartSignalAdmission()) {
          throw new Error("expected restart-signal fence");
        }
      }
      firstFailed.resolve();
      throw new GatewayDrainingError();
    });
    await firstFailed.promise;
    if (admission === "pending restart") {
      markGatewayRestartDraining();
    }
    await vi.waitFor(() => expect(queuedState()).toBeUndefined());
    await waitForRoots();
    expect(attempts).toBe(1);
    if (admission === "open") {
      expect(abandoned).toHaveBeenCalledOnce();
    }
  },
);

it.each(["followup", "collect"] as const)(
  "resumes by itself after a restart signal rolls back (%s)",
  async (mode) => {
    resetGatewayWorkAdmission();
    const queueKey = `test-restart-signal-rollback-${mode}`;
    const run = createRun({ prompt: "queued during pending restart" });
    enqueueFollowupRun(queueKey, run, { mode, debounceMs: 0, cap: 50 });
    const signal = beginGatewayRestartSignalAdmission();
    if (!signal) {
      throw new Error("expected restart-signal fence");
    }

    const delivered = createDeferred();
    const execute = vi.fn(async () => {
      delivered.resolve();
    });
    try {
      scheduleFollowupDrain(queueKey, execute);
      expect(execute).not.toHaveBeenCalled();
      expect(getExistingFollowupQueue(queueKey)?.items).toEqual([run]);
      expect(signal.rollback()).toBe(true);
      await delivered.promise;
      await run.controllerInput!.settlement.promise;
      await run.controllerInput!.claim?.settlement.promise;
      await waitForRoots();
      expect(execute).toHaveBeenCalledOnce();
      expect(getExistingFollowupQueue(queueKey)).toBeUndefined();
    } finally {
      signal.rollback();
      clearFollowupQueue(queueKey, "reset");
      resetGatewayWorkAdmission();
    }
  },
);

it.each(["old", "new"] as const)(
  "drains a pending overflow summary after future drops switch to %s",
  async (dropPolicy) => {
    const summarizeSettings: QueueSettings = { ...defaults, cap: 1, dropPolicy: "summarize" };
    const nonOutcomeAbandoned = vi.fn();
    const nonOutcomeDisposition = vi.fn();
    const nonOutcomeSettled = vi.fn();
    const createRecordedNonOutcome = (prompt: string) => {
      const run = createRun({ prompt });
      run.onQueueDisposition = nonOutcomeDisposition;
      run.turnAdoptionLifecycle = {
        admission: "cancel-only",
        onAdopted: vi.fn(),
        onAbandoned: nonOutcomeAbandoned,
        onSettled: nonOutcomeSettled,
      };
      return run;
    };
    const first = createRun({ prompt: "first overflowed message" });
    const second =
      dropPolicy === "old"
        ? createRecordedNonOutcome("second queued message")
        : createRun({ prompt: "second queued message" });
    const third =
      dropPolicy === "new"
        ? createRecordedNonOutcome("third rejected message")
        : createRun({ prompt: "third queued message" });
    const deliveredPrompts: string[] = [];
    let forcedCleanup = false;
    let timerFired = false;

    expect(enqueueFollowupRun(key, first, summarizeSettings)).toBe(true);
    expect(enqueueFollowupRun(key, second, summarizeSettings)).toBe(true);
    const queue = queuedState();
    expect(queue).toMatchObject({
      dropPolicy: "summarize",
      droppedCount: 1,
      summarySources: [first],
    });
    expect(queue?.items).toEqual([second]);

    const admitted = enqueueFollowupRun(key, third, {
      ...summarizeSettings,
      dropPolicy,
    });
    expect(admitted).toBe(dropPolicy === "old");
    expect(queuedState()).toBe(queue);
    expect(queue).toMatchObject({
      dropPolicy,
      droppedCount: 1,
      summarySources: [first],
    });
    expect(queue?.items).toEqual([dropPolicy === "old" ? third : second]);

    const timer = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 0);
    });
    scheduleFollowupDrain(key, async (run) => {
      deliveredPrompts.push(run.prompt);
    });

    for (let pass = 0; pass < 2_000 && queuedState(); pass += 1) {
      await Promise.resolve();
    }
    if (queuedState()) {
      forcedCleanup = true;
      clearFollowupQueue(key, "reset");
    }
    await timer;
    await waitForRoots();

    expect(forcedCleanup).toBe(false);
    expect(timerFired).toBe(true);
    expect(deliveredPrompts).toHaveLength(2);
    expect(deliveredPrompts[0]).toBe("first overflowed message");
    expect(deliveredPrompts[1]).toBe(
      dropPolicy === "old" ? "third queued message" : "second queued message",
    );
    expect(nonOutcomeDisposition).toHaveBeenCalledWith(`queue-cap-${dropPolicy}`);
    expect(nonOutcomeAbandoned).toHaveBeenCalledOnce();
    expect(nonOutcomeSettled).toHaveBeenCalledTimes(1);
    expect(queuedState()).toBeUndefined();
  },
);

it("retires queued followups and callbacks when restart shutdown commits", async () => {
  const abandoned = vi.fn();
  const settled = vi.fn();
  const staleCalls: FollowupRun[] = [];
  const queued = createRun({ prompt: "retire on lifecycle restart" });
  queued.turnAdoptionLifecycle = {
    admission: "cancel-only",
    onAdopted: async () => {},
    onAbandoned: abandoned,
    onSettled: settled,
  };

  enqueueFollowupRun(
    key,
    queued,
    defaults,
    "message-id",
    async (run) => {
      staleCalls.push(run);
    },
    false,
  );
  expect(queuedState()?.items).toEqual([queued]);

  markGatewayRestartDraining();
  expect(queuedState()?.items).toEqual([queued]);
  await stopSession({
    source: "restart",
    capture: captureSessionControllerStop({ inputs: [queued.controllerInput!] }),
  }).completed;
  await queued.controllerInput!.settlement.promise;

  expect(queuedState()).toBeUndefined();
  expect(abandoned).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledOnce();
  resetGatewayWorkAdmission();
  enqueueFollowupRun(key, createRun({ prompt: "fresh lifecycle" }), defaults);
  await nextTurn();
  expect(staleCalls).toHaveLength(0);
  expect(queuedState()?.items).toHaveLength(1);
});

it.each(["outside the turn", "inside the turn"] as const)(
  "preserves a claimed input for typed shutdown cancellation when restart begins %s",
  async (requester) => {
    const otherKey = `${key}-other`;
    const queued = createRun({ prompt: "queued before restart" });
    enqueueFollowupRun(otherKey, queued, defaults, "message-id", async () => {}, false);
    const input = reserveSessionControllerSource(key, { policy: defaults });
    const claim = tryClaimSessionControllerTask(input);
    if (!claim) {
      throw new Error("expected turn claim");
    }
    const waiting = reserveSessionControllerSource(key, { policy: defaults });
    const operation = createReplyOperation({
      sessionKey: key,
      sessionId: "running-session",
      resetTriggered: false,
      mailboxClaim: claim,
      upstreamAbortSignal: claim.abortController.signal,
    });
    try {
      if (requester === "inside the turn") {
        withSessionControllerOwner(operation, () => markGatewayRestartDraining());
      } else {
        markGatewayRestartDraining();
      }
      expect(getExistingFollowupQueue(otherKey)?.items).toEqual([queued]);
      expect(waiting.abortSignal.aborted).toBe(false);
      await stopSession({
        source: "restart",
        capture: captureSessionControllerStop({ inputs: [queued.controllerInput!, waiting] }),
      }).completed;
      await queued.controllerInput!.settlement.promise;
      await waiting.settlement.promise;
      expect(isAgentRunRestartAbortReason(waiting.abortSignal.reason)).toBe(true);
      expect(getExistingFollowupQueue(otherKey)).toBeUndefined();
      expect(input.abortSignal.aborted).toBe(false);
      expect(claim.abortController.signal.aborted).toBe(false);
      expect(operation.abortSignal.aborted).toBe(false);

      expect(stopReplyOperationForRestart(operation)).toBe(true);
      expect(operation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
    } finally {
      operation.complete();
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
      clearFollowupQueue(otherKey, "reset");
    }
  },
);

it.each([
  { mode: "collect", kind: "external_user", senderIsOwner: true, owner: true },
  { mode: "collect", kind: "inter_session", senderIsOwner: true, owner: false },
  { mode: "collect", kind: "internal_system", senderIsOwner: true, owner: false },
  { mode: "collect", kind: "external_user", senderIsOwner: false, owner: false },
  { mode: "followup", kind: "external_user", senderIsOwner: true, owner: true },
  { mode: "followup", kind: "inter_session", senderIsOwner: true, owner: false },
  { mode: "followup", kind: "internal_system", senderIsOwner: true, owner: false },
  { mode: "followup", kind: "external_user", senderIsOwner: false, owner: false },
] as const)(
  "preserves trusted owner provenance for $mode/$kind/$senderIsOwner",
  async ({ mode, kind, senderIsOwner, owner }) => {
    const inputProvenance = { kind, sourceTool: "test" };
    const settings: QueueSettings = {
      mode,
      debounceMs: 0,
      cap: mode === "collect" ? 50 : 1,
      dropPolicy: "summarize",
    };
    const firstDelivery = createDeferred<FollowupRun>();
    const retried = createDeferred<FollowupRun>();
    const liveItem = createDeferred<FollowupRun>();
    let attempts = 0;
    for (const prompt of ["first", "second"]) {
      const run = createRun({ prompt });
      run.run.senderIsOwner = senderIsOwner;
      run.run.inputProvenance = inputProvenance;
      run.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
        input: { text: prompt, senderIsOwner, provenance: inputProvenance },
        target: {
          agentId: run.run.agentId,
          sessionId: run.run.sessionId,
          sessionKey: key,
          sessionEntry: undefined,
        },
      });
      enqueueFollowupRun(key, run, settings);
    }
    scheduleFollowupDrain(key, async (run) => {
      attempts += 1;
      if (attempts === 1) {
        firstDelivery.resolve(run);
        if (mode === "followup") {
          rejectQueuePreparation(run, new Error("reply lane busy"));
        }
      } else if (attempts === 2) {
        retried.resolve(run);
      } else {
        liveItem.resolve(run);
      }
    });
    const deliveries = [await firstDelivery.promise];
    if (mode === "followup") {
      deliveries.push(await retried.promise);
      expect((await liveItem.promise).prompt).toBe("second");
    }
    for (const run of deliveries) {
      expect(run.prompt).toEqual(
        mode === "collect"
          ? expect.stringMatching(/^\[Queued messages while agent was busy\][\s\S]*first/)
          : "first",
      );
      expect(run.run).toMatchObject({ senderIsOwner, inputProvenance });
      for (const message of [
        run.userTurnTranscriptRecorder?.message,
        await run.userTurnTranscriptRecorder?.resolveMessage(),
      ]) {
        expect(message).toMatchObject({
          provenance: inputProvenance,
          __openclaw: { senderIsOwner: owner },
        });
      }
    }
  },
);
