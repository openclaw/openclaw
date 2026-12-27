import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { createExecRequestOwner, withExecRequestTurn } from "../infra/exec-request-context.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { createDeferredCore } from "../shared/deferred.js";
import { forceKillAdmittedSession, SessionForceKillReadError } from "./session-force-kill.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
} from "./session-force-kill.test-support.js";

function stuckSession(name: string, storePath = `/synthetic/force-kill/${name}.json`) {
  const sessionKey = `agent:main:${name}`;
  const sessionId = randomUUID();
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false, target });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });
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

it("leaves commands of a later turn alone during background cleanup", async () => {
  const session = stuckSession("force-kill-later-turn");
  const { cleanup } = forceKill(session);

  const identity = {
    sessionKey: session.sessionKey,
    sessionId: session.sessionId,
    agentId: "main",
    runId: "later-turn",
  };
  const laterOwner = createExecRequestOwner(identity);
  const release = createDeferredCore();
  const laterTurn = withExecRequestTurn({ identity, owners: [laterOwner] }, () => release.promise);
  onTestFinished(async () => {
    release.resolve();
    await laterTurn;
  });
  await cleanup;

  expect(laterOwner.signal.aborted).toBe(false);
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

it("cancels only the admitted session's commands", async () => {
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
  await cleanup;

  expect(admitted.signal.aborted).toBe(true);
  expect(replaced.signal.aborted).toBe(false);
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
