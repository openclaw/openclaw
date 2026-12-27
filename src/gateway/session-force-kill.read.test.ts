import { randomUUID } from "node:crypto";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { forceKillTestContext } from "./session-force-kill.test-support.js";

// mock-isolation: the session read stands in for a state worker that never answers.
vi.mock("./server-methods/chat-aborted-partial.js", () => ({
  prepareChatAbortSessionSnapshot: () => new Promise(() => {}),
}));

const { FORCE_KILL_SESSION_READ_TIMEOUT_MS, SessionForceKillReadError, forceKillSession } =
  await import("./session-force-kill.js");

afterEach(() => {
  vi.useRealTimers();
});

it("acts on the running turn when the session store doesn't answer", async () => {
  vi.useFakeTimers();
  const sessionKey = "agent:main:force-kill-hung-store";
  const sessionId = randomUUID();
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    resetTriggered: false,
    target: captureSessionTarget({
      storeScope: "/synthetic/force-kill/hung.json",
      sessionKey,
      incarnation: sessionId,
      agentId: "main",
    }),
  });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });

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

it("says the store didn't answer when there is no running turn to act on", async () => {
  vi.useFakeTimers();
  const killed = forceKillSession({
    context: forceKillTestContext(),
    sessionKey: "agent:main:force-kill-hung-idle",
    agentId: "main",
  });
  const rejected = expect(killed).rejects.toBeInstanceOf(SessionForceKillReadError);
  await vi.advanceTimersByTimeAsync(FORCE_KILL_SESSION_READ_TIMEOUT_MS);
  await rejected;
});

it("keeps queued messages when the store doesn't answer and nothing is running", async () => {
  vi.useFakeTimers();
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
