import { afterEach, expect, it, vi } from "vitest";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import { logWarn } from "../logger.js";
import { withhold } from "../sessions/owed.js";
import type { ReplyMessageInjectionOptions } from "../sessions/session-controller.contracts.js";
import { steerSessionControllerOperation } from "../sessions/session-controller.steer.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "./bash-tools.exec-notify.js";

// mock-isolation: The session queue, owed store and active run are the boundaries under test;
// each is replaced by a recorder so the steer's outcome can be driven exactly as Codex reports it.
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
  getSessionControllerOperation: vi.fn(() => ({ sessionId: "chat-session" })),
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

async function exitWhileStartingRunWaits(
  outcome: "consumed" | "cancelled",
  extra: { resumesYieldedRun?: true } = {},
) {
  let options: ReplyMessageInjectionOptions | undefined;
  vi.mocked(steerSessionControllerOperation).mockImplementation(async (params) => {
    options = params.options;
    const recorder = vi.mocked(createUserTurnTranscriptRecorder).mock.calls[0]?.[0];
    await recorder?.onMessagePersisted?.({ role: "user", content: "", timestamp: 0 } as never);
    return { status: "indeterminate", errorMessage: "steer unconfirmed" };
  });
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
  await maybeNotifyOnExit(session, "failed", false);
  if (extra.resumesYieldedRun) {
    return;
  }
  await vi.waitFor(() => expect(options).toBeDefined());
  if (outcome === "consumed") {
    options?.onQueueConsumed?.();
  }
  options?.onQueueSettled?.();
  await Promise.resolve();
}

it("keeps the queued completion when the starting run ends before consuming the steer", async () => {
  await exitWhileStartingRunWaits("cancelled");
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

it("leaves a run that yielded on the command to its queued completion", async () => {
  await exitWhileStartingRunWaits("consumed", { resumesYieldedRun: true });
  await Promise.resolve();
  expect(steerSessionControllerOperation).not.toHaveBeenCalled();
  expect(withhold).not.toHaveBeenCalled();
  expect(wake.cancel).not.toHaveBeenCalled();
});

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
