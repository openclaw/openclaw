import { afterEach, expect, it, vi } from "vitest";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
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
    // The wake stays queued behind the starting run for the whole test.
    settled: new Promise<never>(() => {}),
  })),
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

/** Codex's unconfirmed steer: it persists the input at the deadline, then reports `outcome`. */
async function exitWhileStartingRunWaits(
  outcome: "consumed" | "cancelled",
  extra: { resumesYieldedRun?: true } = {},
) {
  let options: ReplyMessageInjectionOptions | undefined;
  vi.mocked(steerSessionControllerOperation).mockImplementation(async (params) => {
    options = params.options;
    // Codex writes the accepted input at its confirmation deadline whether or not it consumed it.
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
