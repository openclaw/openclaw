import { afterEach, assert, expect, it, vi } from "vitest";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { scheduleFollowupDrain } from "../auto-reply/reply/queue/drain.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import {
  beginGatewayRestartSignalAdmission,
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { getSessionControllerWorkCount } from "./session-controller.lifecycle.js";
import { getExistingSessionControllerMailbox } from "./session-controller.mailbox.js";
import { createReplyOperation } from "./session-controller.operation.js";

// Runs once, between the pick and the turn's admission, for the origin it is set to.
const refusal = vi.hoisted(() => ({ origin: "", begin: () => {} }));
vi.mock("../process/gateway-work-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/gateway-work-admission.js")>();
  const runWithGatewayDetachedWorkContinuation: typeof actual.runWithGatewayDetachedWorkContinuation =
    async (run, origin, signal) => {
      if (origin === refusal.origin) {
        refusal.origin = "";
        refusal.begin();
        throw new actual.GatewayDrainingError();
      }
      return await actual.runWithGatewayDetachedWorkContinuation(run, origin, signal);
    };
  return { ...actual, runWithGatewayDetachedWorkContinuation };
});

const key = "agent:mailbox:restart";
let restart: ReturnType<typeof beginGatewayRestartSignalAdmission>;
const beginRestart = () => {
  restart = beginGatewayRestartSignalAdmission();
  assert(restart);
};

const places = [
  "before the pick",
  "while the delivery is prepared",
  "before the picked turn starts",
  "at the turn's admission",
] as const;

/** Queues one turn behind a running one and lets a restart begin at the given place. */
function queueTurnAndBeginRestart(place: (typeof places)[number]) {
  const active = createReplyOperation({
    sessionKey: key,
    sessionId: "running-turn",
    resetTriggered: false,
  });
  const execute = vi.fn(async () => {});
  const mode = place === "while the delivery is prepared" ? "collect" : "followup";
  enqueueFollowupRun(key, createQueueTestRun({ prompt: "waiting" }), {
    mode,
    debounceMs: 0,
    cap: 50,
  });
  scheduleFollowupDrain(key, execute);
  const mailbox = getExistingSessionControllerMailbox(key);
  assert(mailbox);
  const wake = vi.spyOn(mailbox, "wake");
  if (place === "before the pick") {
    beginRestart();
  } else if (place === "before the picked turn starts") {
    const dispatch = mailbox.dispatch;
    assert(dispatch);
    mailbox.dispatch = (claim) => {
      mailbox.dispatch = dispatch;
      beginRestart();
      return dispatch(claim);
    };
  } else {
    refusal.begin = beginRestart;
    refusal.origin =
      place === "at the turn's admission" ? "session:mailbox-turn" : "session:mailbox-preparation";
  }
  active.complete();
  return { execute, mailbox, wake };
}

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 50);
  });

afterEach(() => {
  refusal.origin = "";
  restart?.rollback();
  restart = null;
  clearFollowupQueue(key, "reset");
  resetGatewayWorkAdmission();
});

it.each(places)(
  "holds a turn when a restart begins %s and runs it once by itself when it is called off",
  async (place) => {
    const { execute, mailbox, wake } = queueTurnAndBeginRestart(place);
    await vi.waitFor(() => expect(restart).toBeTruthy());
    await settle();
    expect(execute).not.toHaveBeenCalled();
    expect(mailbox.items).toHaveLength(1);
    // Nothing spins and nothing counts as work that shutdown would wait for.
    const wakes = wake.mock.calls.length;
    expect(wakes).toBeLessThanOrEqual(3);
    expect(getSessionControllerWorkCount()).toBe(0);
    await settle();
    expect(wake.mock.calls.length).toBe(wakes);

    expect(restart?.rollback()).toBe(true);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await settle();
    expect(execute).toHaveBeenCalledOnce();
  },
);

it.each(places)("never runs a held turn when a restart begins %s and commits", async (place) => {
  const { execute } = queueTurnAndBeginRestart(place);
  await vi.waitFor(() => expect(restart).toBeTruthy());
  await settle();
  markGatewayRestartDraining();
  await settle();
  expect(execute).not.toHaveBeenCalled();
  expect(getSessionControllerWorkCount()).toBe(0);
});

it("does not count a held turn as running work right after an earlier message", async () => {
  const execute = vi.fn(async () => {});
  const queue = (messageId: string) => {
    enqueueFollowupRun(key, createQueueTestRun({ prompt: messageId, messageId }), {
      mode: "followup",
      debounceMs: 0,
      cap: 50,
    });
    scheduleFollowupDrain(key, execute);
  };
  queue("first");
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await settle();
  // The finished message leaves a cleanup timer behind.
  expect(getExistingSessionControllerMailbox(key)?.timer).toBeDefined();
  expect(getSessionControllerWorkCount()).toBe(0);

  beginRestart();
  queue("second");
  await settle();
  expect(execute).toHaveBeenCalledOnce();
  expect(getSessionControllerWorkCount()).toBe(0);

  expect(restart?.rollback()).toBe(true);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
});

it("does not count a message that is still being held for more as running work", async () => {
  const execute = vi.fn(async () => {});
  enqueueFollowupRun(key, createQueueTestRun({ prompt: "waiting" }), {
    mode: "followup",
    debounceMs: 300,
    cap: 50,
  });
  scheduleFollowupDrain(key, execute);
  await vi.waitFor(() => expect(getSessionControllerWorkCount()).toBe(1));

  beginRestart();
  expect(getSessionControllerWorkCount()).toBe(0);
  expect(restart?.rollback()).toBe(true);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
});

it("waits for the restart only once however often the mailbox wakes", async () => {
  const { execute, mailbox, wake } = queueTurnAndBeginRestart("before the pick");
  for (let index = 0; index < 20; index++) {
    mailbox.wake();
  }
  await settle();
  const before = wake.mock.calls.length;
  expect(restart?.rollback()).toBe(true);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await settle();
  // One wake from the restart, the rest from the turn that ran.
  expect(wake.mock.calls.length - before).toBeLessThanOrEqual(3);
});

it("reports a wake that fails after the restart is called off", async () => {
  const { mailbox } = queueTurnAndBeginRestart("before the pick");
  await settle();
  const { defaultRuntime } = await import("../runtime.js");
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(mailbox, "wake").mockImplementationOnce(() => {
    throw new GatewayDrainingError("wake failed");
  });
  expect(restart?.rollback()).toBe(true);
  await vi.waitFor(() =>
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("mailbox wake after restart failed"),
    ),
  );
  error.mockRestore();
});
