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

function stuckSession(name: string, store?: string) {
  const sessionKey = `agent:main:${name}`;
  const sessionId = randomUUID();
  const target = captureSessionTarget({
    storeScope: store ? `${store}/sessions.json` : "/synthetic/force-kill/" + sessionId,
    ...(store ? { physicalStorePath: `${store}/sessions.sqlite` } : {}),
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
    turnsSignalled: 1,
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

it("leaves a key active in two stores to Stop", async () => {
  const first = stuckSession("force-kill-two-stores", "/stores/first");
  const second = stuckSession("force-kill-two-stores", "/stores/second");

  const { receipt, cleanup } = forceKillSession({
    cfg: {},
    sessionKey: first.sessionKey,
    agentId: "main",
  });
  await cleanup;

  expect(receipt).toMatchObject({ found: true, turnsSignalled: 0 });
  expect(receipt.found && receipt.failures).toEqual([
    expect.stringContaining("is running in more than one session store"),
  ]);
  expect(first.operation.abortSignal.aborted).toBe(false);
  expect(second.operation.abortSignal.aborted).toBe(false);
});

it("leaves commands of a key active in two stores to Stop", async () => {
  const sessionKey = "agent:main:force-kill-two-store-commands";
  const owners = ["/stores/first/sessions.json", "/stores/second/sessions.json"].map(
    (storePath, index) => {
      const identity = { sessionKey, agentId: "main", runId: `store-run-${index}`, storePath };
      const owner = createExecRequestOwner(identity);
      const release = createDeferredCore();
      const turn = withExecRequestTurn({ identity, owners: [owner] }, () => release.promise);
      onTestFinished(async () => {
        release.resolve();
        await turn;
      });
      return owner;
    },
  );

  const { receipt, cleanup } = forceKillSession({ cfg: {}, sessionKey, agentId: "main" });
  await cleanup;

  expect(receipt).toMatchObject({ found: true });
  expect(owners.map((owner) => owner.signal.aborted)).toEqual([false, false]);
});
