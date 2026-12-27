import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { createExecRequestOwner, withExecRequestTurn } from "../infra/exec-request-context.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as sessionRead from "./server-methods/chat-aborted-partial.js";
import {
  FORCE_KILL_SESSION_READ_TIMEOUT_MS,
  forceKillAdmittedSession,
  forceKillSession,
  SessionForceKillReadError,
} from "./session-force-kill.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
  startForceKillTestTurn,
} from "./session-force-kill.test-support.js";

function stuckSession(name: string, storePath = `/synthetic/force-kill/${name}.json`) {
  const sessionKey = `agent:main:${name}`;
  const sessionId = randomUUID();
  const { operation, target } = startForceKillTestTurn(sessionKey, sessionId, storePath);
  const snapshot = admittedSessionSnapshot({ sessionKey, sessionId, storePath });
  return { sessionKey, sessionId, target, operation, snapshot };
}

function forceKill(session: ReturnType<typeof stuckSession>) {
  return forceKillAdmittedSession({
    context: forceKillTestContext(),
    sessionKey: session.sessionKey,
    snapshot: session.snapshot,
  });
}

it("ends a turn that never settles and its queued work without waiting", async () => {
  const session = stuckSession("force-kill-stuck");
  const queued = reserveSessionControllerSource(session.sessionKey, {
    target: session.target,
    policy: { mode: "followup" },
  });
  onTestFinished(() => retireSessionControllerInput(queued));

  const { receipt, cleanup } = forceKill(session);

  expect(session.operation.abortSignal.aborted).toBe(true);
  expect(queued.abortSignal.aborted).toBe(true);
  expect(receipt).toMatchObject({
    found: true,
    sessionKey: session.sessionKey,
    turnsSignalled: 1,
    queuedCancelled: 1,
    failures: [],
  });
  await cleanup;
});

it("stops only the admitted store's turn when the key is active in two stores", async () => {
  const admitted = stuckSession("force-kill-two-stores", "/stores/admitted/sessions.json");
  const other = stuckSession("force-kill-two-stores", "/stores/other/sessions.json");

  const { receipt, cleanup } = forceKill(admitted);
  await cleanup;

  expect(receipt).toMatchObject({ found: true, turnsSignalled: 1 });
  expect(admitted.operation.abortSignal.aborted).toBe(true);
  expect(other.operation.abortSignal.aborted).toBe(false);
});

it("spares commands from a replaced session and commands started during cleanup", async () => {
  const session = stuckSession("force-kill-command-owner");
  const command = (sessionId: string, runId: string) => {
    const identity = { sessionKey: session.sessionKey, sessionId, agentId: "main", runId };
    const owner = createExecRequestOwner(identity);
    const release = createDeferredCore();
    const turn = withExecRequestTurn({ identity, owners: [owner] }, () => release.promise);
    onTestFinished(async () => {
      release.resolve();
      await turn;
    });
    return owner;
  };
  const admitted = command(session.sessionId, "admitted-run");
  const replaced = command("replaced-session", "replaced-run");

  const { cleanup } = forceKill(session);
  const later = command(session.sessionId, "later-turn");
  await cleanup;

  expect(admitted.signal.aborted).toBe(true);
  expect(replaced.signal.aborted).toBe(false);
  expect(later.signal.aborted).toBe(false);
});

it("reports a failed session read instead of a session that isn't running", () => {
  expect(() =>
    forceKillAdmittedSession({
      context: forceKillTestContext(),
      sessionKey: "agent:main:force-kill-unreadable",
      snapshot: { ok: false, error: new Error("worker busy") },
    }),
  ).toThrow(SessionForceKillReadError);
});

function stallSessionRead() {
  vi.useFakeTimers();
  const read = vi.spyOn(sessionRead, "prepareChatAbortSessionSnapshot");
  read.mockImplementationOnce(() => new Promise(() => {}));
  onTestFinished(() => {
    read.mockRestore();
    vi.useRealTimers();
  });
}

it("acts on the running turn when the session store doesn't answer", async () => {
  stallSessionRead();
  const { sessionKey, operation } = stuckSession("force-kill-hung-store");

  const killed = forceKillSession({ context: forceKillTestContext(), sessionKey, agentId: "main" });
  await vi.advanceTimersByTimeAsync(FORCE_KILL_SESSION_READ_TIMEOUT_MS);
  const { receipt } = await killed;

  expect(operation.abortSignal.aborted).toBe(true);
  expect(receipt).toMatchObject({
    found: true,
    turnsSignalled: 1,
    storeUnanswered: true,
    failures: [],
  });
});

it("keeps queued messages when the store doesn't answer and nothing is running", async () => {
  stallSessionRead();
  const sessionKey = "agent:main:force-kill-hung-queued";
  const sessionId = randomUUID();
  const queued = reserveSessionControllerSource(sessionKey, {
    target: captureSessionTarget({
      storeScope: "/synthetic/force-kill/hung-queued.json",
      sessionKey,
      incarnation: sessionId,
      agentId: "main",
    }),
    policy: { mode: "followup" },
  });
  onTestFinished(() => retireSessionControllerInput(queued));

  const killed = forceKillSession({ context: forceKillTestContext(), sessionKey, agentId: "main" });
  const rejected = expect(killed).rejects.toBeInstanceOf(SessionForceKillReadError);
  await vi.advanceTimersByTimeAsync(FORCE_KILL_SESSION_READ_TIMEOUT_MS);
  await rejected;

  expect(queued.abortSignal.aborted).toBe(false);
});
