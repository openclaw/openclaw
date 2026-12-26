import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";

const reaped = vi.hoisted(() => ({ calls: [] as string[] }));
// mock-isolation: the background cascade needs a subagent registry and state database.
vi.mock("../agents/subagents/cancel-descendants.js", () => ({
  abortControlledSubagents: async (params: { sessionKey: string }) => {
    reaped.calls.push(params.sessionKey);
    return {};
  },
}));

const { forceKillSession } = await import("./session-force-kill.js");

it("ends a turn that never settles and its queued work without waiting", async () => {
  const sessionKey = "agent:main:force-kill-stuck";
  const sessionId = randomUUID();
  const target = captureSessionTarget({
    storeScope: "/synthetic/force-kill/" + sessionId,
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    resetTriggered: false,
    target,
  });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });
  const queued = reserveSessionControllerSource(sessionKey, {
    target,
    policy: { mode: "followup" },
  });
  onTestFinished(() => retireSessionControllerInput(queued));

  const result = forceKillSession({ cfg: {}, sessionKey, agentId: "main" });

  expect(operation.abortSignal.aborted).toBe(true);
  expect(queued.abortSignal.aborted).toBe(true);
  expect(result).toMatchObject({
    found: true,
    sessionKey,
    turnsAborted: 1,
    queuedCancelled: 1,
    failures: [],
  });
  await vi.waitFor(() => expect(reaped.calls).toEqual([sessionKey]));
});
