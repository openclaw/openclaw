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
import { forceKillSession } from "./session-force-kill.js";

function stuckSession(name: string) {
  const sessionKey = `agent:main:${name}`;
  const sessionId = randomUUID();
  const target = captureSessionTarget({
    storeScope: "/synthetic/force-kill/" + sessionId,
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false, target });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });
  return { sessionKey, sessionId, target, operation };
}

it("ends a turn that never settles and its queued work without waiting", async () => {
  const { sessionKey, target, operation } = stuckSession("force-kill-stuck");
  const queued = reserveSessionControllerSource(sessionKey, {
    target,
    policy: { mode: "followup" },
  });
  onTestFinished(() => retireSessionControllerInput(queued));

  const { receipt, cleanup } = forceKillSession({ cfg: {}, sessionKey, agentId: "main" });

  expect(operation.abortSignal.aborted).toBe(true);
  expect(queued.abortSignal.aborted).toBe(true);
  expect(receipt).toMatchObject({
    found: true,
    sessionKey,
    turnsAborted: 1,
    queuedCancelled: 1,
    failures: [],
  });
  await cleanup;
});

it("leaves commands of a later turn alone during background cleanup", async () => {
  const { sessionKey, sessionId } = stuckSession("force-kill-later-turn");
  const { cleanup } = forceKillSession({ cfg: {}, sessionKey, agentId: "main" });

  const identity = { sessionKey, sessionId, agentId: "main", runId: "later-turn" };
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
