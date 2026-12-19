import { afterEach, expect, it, vi } from "vitest";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import { logWarn } from "../logger.js";
import { owe, withhold } from "../sessions/owed.js";
import type { ReplyMessageInjectionOptions } from "../sessions/session-controller.contracts.js";
import { steerSessionControllerOperation } from "../sessions/session-controller.steer.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { acknowledgeNotifyOnExitFrom, addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "./bash-tools.exec-notify.js";

const wake = vi.hoisted(() => ({ cancel: vi.fn(() => true) }));
vi.mock("../auto-reply/reply/session-event-batch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-batch.js")>()),
  enqueueBatchedSessionEventForHost: vi.fn(() => ({
    cancel: wake.cancel,
    settled: new Promise<never>(() => {}),
  })),
}));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
}));
vi.mock("../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/owed.js")>()),
  owe: vi.fn(async () => {}),
  readPendingOwed: vi.fn(async () => undefined),
  withhold: vi.fn(async () => {}),
}));
vi.mock("../sessions/session-controller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.js")>()),
  getSessionControllerOperation: vi.fn(() => ({
    sessionId: "chat-session",
    ownerSettlement: new Promise<never>(() => {}),
  })),
}));
vi.mock("../sessions/session-controller.message-injection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.message-injection.js")>()),
  captureReplyMessageInjectionTarget: vi.fn(() => ({ runId: "starting-run" })),
}));
vi.mock("../sessions/session-controller.steer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.steer.js")>()),
  steerSessionControllerOperation: vi.fn(),
}));
vi.mock("../sessions/user-turn-transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/user-turn-transcript.js")>()),
  createUserTurnTranscriptRecorder: vi.fn(() => ({})),
}));
vi.mock("../gateway/operator-run-recovery-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/operator-run-recovery-source.js")>()),
  captureQueuedOperatorRecoverySource: vi.fn(() => undefined),
}));
vi.mock("../auto-reply/reply/session-event-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-target.js")>()),
  readSessionEventTargetOperatorAuthority: vi.fn(() => undefined),
}));

afterEach(() => {
  vi.clearAllMocks();
  resetProcessRegistryForTests();
});

function startingSession(extra: { resumesYieldedRun?: true } = {}) {
  const session = createProcessSessionFixture({ id: "late-steer", backgrounded: true });
  Object.assign(session, {
    agentId: "main",
    sessionKey: "agent:main:chat",
    notifyOnExit: true,
    exitCode: 1,
    startedByRunId: "starting-run",
    notifySessionTarget: {
      sessionKey: "agent:main:chat",
      storePath: "/tmp/sessions",
    } as SessionEventTarget,
    ...extra,
  });
  addSession(session);
  return session;
}

it("skips steering when the launching chat polls during storage", async () => {
  const session = startingSession();
  vi.mocked(owe).mockImplementationOnce(async () => {
    acknowledgeNotifyOnExitFrom(session, session);
  });
  await maybeNotifyOnExit(session, "failed", false);
  expect(wake.cancel).toHaveBeenCalledOnce();
  expect(steerSessionControllerOperation).not.toHaveBeenCalled();
});

it("withdraws the pending steer and wake only for the launching chat's poll", async () => {
  const session = startingSession();
  vi.mocked(steerSessionControllerOperation).mockResolvedValueOnce({
    status: "indeterminate",
    errorMessage: "pending",
  });
  await maybeNotifyOnExit(session, "failed", false);
  const options = vi.mocked(steerSessionControllerOperation).mock.calls[0]?.[0].options;
  expect(options).not.toHaveProperty("steeringMode");
  acknowledgeNotifyOnExitFrom(session, { agentId: session.agentId, sessionKey: "other" });
  expect(wake.cancel).not.toHaveBeenCalled();
  expect(options?.abortSignal?.aborted).not.toBe(true);
  acknowledgeNotifyOnExitFrom(session, session);
  expect(wake.cancel).toHaveBeenCalledOnce();
  expect(options?.abortSignal?.aborted).toBe(true);
  expect(() => options?.assertCurrent?.()).toThrow();
  options?.onQueueSettled?.();
});

async function exitWhileStartingRunWaits(outcome: "consumed" | "cancelled" | "transcript") {
  let options: ReplyMessageInjectionOptions | undefined;
  vi.mocked(steerSessionControllerOperation).mockImplementation(async (params) => {
    options = params.options;
    const recorder = vi.mocked(createUserTurnTranscriptRecorder).mock.calls[0]?.[0];
    await recorder?.onMessagePersisted?.({ role: "user", content: "", timestamp: 0 } as never);
    if (outcome === "transcript") {
      return { status: "accepted" };
    }
    return { status: "indeterminate", errorMessage: "steer unconfirmed" };
  });
  const session = startingSession();
  await maybeNotifyOnExit(session, "failed", false);
  await vi.waitFor(() => expect(options).toBeDefined());
  if (outcome === "consumed") {
    options?.onExecResultConsumed?.();
  }
  options?.onQueueSettled?.();
  await Promise.resolve();
}

it("keeps the queued completion when the starting run ends before consuming the steer", async () => {
  await exitWhileStartingRunWaits("cancelled");
  const [owed] = vi.mocked(owe).mock.calls[0]!;
  expect(owed.execResults).toEqual([{ id: owed.id, length: owed.text.length }]);
  await vi.waitFor(() => expect(steerSessionControllerOperation).toHaveBeenCalledOnce());
  expect(withhold).not.toHaveBeenCalled();
  expect(wake.cancel).not.toHaveBeenCalled();
});

it("retires the queued completion once the starting run consumes the steer late", async () => {
  await exitWhileStartingRunWaits("consumed");
  await vi.waitFor(() => expect(wake.cancel).toHaveBeenCalledOnce());
  expect(withhold).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "exec" }),
    "failed",
    "interrupted",
  );
});

it.each(["yielded", "finished", "unknown"])(
  "stores a %s launching run's wake without a steer",
  async (state) => {
    const session = startingSession(state === "yielded" ? { resumesYieldedRun: true } : {});
    if (state !== "yielded") {
      session.startedByRunId = state === "finished" ? "previous-run" : undefined;
    }
    await maybeNotifyOnExit(session, "failed", false);
    const [owed] = vi.mocked(owe).mock.calls[0]!;
    expect(owed.execResults).toEqual([{ id: owed.id, length: owed.text.length, unsteered: true }]);
    await Promise.resolve();
    expect(steerSessionControllerOperation).not.toHaveBeenCalled();
    expect(withhold).not.toHaveBeenCalled();
    expect(wake.cancel).not.toHaveBeenCalled();
  },
);

it("keeps the queued completion when hiding a late-consumed result fails", async () => {
  const full = new Error("database or disk is full");
  vi.mocked(withhold).mockRejectedValueOnce(full).mockRejectedValueOnce(full);
  await exitWhileStartingRunWaits("consumed");
  await vi.waitFor(() => expect(withhold).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("stays queued for its own turn")),
  );
  expect(wake.cancel).not.toHaveBeenCalled();
});

it("keeps the wake when a backend confirms only transcript commitment", async () => {
  await exitWhileStartingRunWaits("transcript");
  expect(withhold).not.toHaveBeenCalled();
  expect(wake.cancel).not.toHaveBeenCalled();
});

it("keeps one queued completion when the active steer is rejected", async () => {
  vi.mocked(steerSessionControllerOperation).mockRejectedValueOnce(new Error("steer rejected"));
  await maybeNotifyOnExit(startingSession(), "failed", false);
  await vi.waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("steer rejected")),
  );
  expect(owe).toHaveBeenCalledOnce();
  expect(withhold).not.toHaveBeenCalled();
  expect(wake.cancel).not.toHaveBeenCalled();
});
