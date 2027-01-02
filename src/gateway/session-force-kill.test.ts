import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import * as registry from "../agents/subagents/registry/subagent-control-kill.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import * as sessionRead from "./server-methods/chat-aborted-partial.js";
import { forceKillSession, SessionForceKillReadError } from "./session-force-kill.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
  forceKillWithSnapshot,
  startForceKillTestCommand,
  startForceKillTestTurn,
} from "./session-force-kill.test-support.js";

const diagnostics = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/force-kill"
        ? { ...logger, warn: diagnostics, info: diagnostics }
        : logger;
    },
  };
});

function stuckSession(name: string) {
  const sessionKey = `agent:main:${name}`;
  const sessionId = randomUUID();
  const storePath = `/synthetic/force-kill/${name}.json`;
  const { operation, target } = startForceKillTestTurn(sessionKey, sessionId, storePath);
  const snapshot = admittedSessionSnapshot({ sessionKey, sessionId, storePath });
  return { sessionKey, sessionId, target, operation, snapshot };
}

function forceKill(
  session: Pick<ReturnType<typeof stuckSession>, "sessionKey" | "snapshot">,
  context = forceKillTestContext(),
) {
  return forceKillWithSnapshot({ context, ...session });
}

it("force-kill suppresses cancellation and cleanup diagnostics for Incognito", async () => {
  const ordinary = stuckSession("force-kill-visible");
  using kill = vi.spyOn(registry, "killAllControlledSubagentRuns");
  kill.mockRejectedValueOnce(new Error("private task text: save failed"));
  await (
    await forceKill(ordinary)
  ).cleanup;
  expect(diagnostics).toHaveBeenCalledWith(expect.stringContaining("is incomplete"));
  expect(diagnostics).not.toHaveBeenCalledWith(expect.stringContaining("private task text"));
  diagnostics.mockClear();

  const incognito = stuckSession("dashboard:incognito-force-kill");
  await (
    await forceKill(incognito)
  ).cleanup;

  expect(incognito.operation.abortSignal.aborted).toBe(true);
  expect(diagnostics).not.toHaveBeenCalled();
});

it("ends a turn that never settles and its queued work without waiting", async () => {
  const session = stuckSession("force-kill-stuck");
  const other = startForceKillTestTurn(session.sessionKey, session.sessionId, "/other/store.json");
  const queued = reserveSessionControllerSource(session.sessionKey, {
    target: session.target,
    policy: { mode: "followup" },
  });
  onTestFinished(() => retireSessionControllerInput(queued));

  const foreign = await forceKill(session, {
    ...forceKillTestContext(),
    resolveGatewayContext: () => undefined,
  });
  expect(foreign.receipt.found).toBe(false);

  const { receipt, cleanup } = await forceKill(session);

  expect(session.operation.abortSignal.reason).toMatchObject({ gatewayStopReason: "rpc" });
  expect(queued.abortSignal.aborted).toBe(true);
  expect(receipt).toMatchObject({
    found: true,
    sessionKey: session.sessionKey,
    turnsSignalled: 1,
    queuedCancelled: 1,
    failures: [],
  });
  await cleanup;
  expect(other.operation.abortSignal.aborted).toBe(false);
});

it("reports a command left after its turn and spares replaced and later commands", async () => {
  const sessionKey = "agent:main:force-kill-command-owner";
  const sessionId = randomUUID();
  const snapshot = admittedSessionSnapshot({ sessionKey, sessionId, storePath: "/store.json" });
  const admitted = startForceKillTestCommand(sessionKey, sessionId);
  const replaced = startForceKillTestCommand(sessionKey, "replaced-session", "replaced-run");

  const { receipt, cleanup } = await forceKill({ sessionKey, snapshot });
  const later = startForceKillTestCommand(sessionKey, sessionId, "later-turn");
  await cleanup;

  expect(receipt.found).toBe(true);
  expect(admitted.signal.aborted).toBe(true);
  expect(replaced.signal.aborted).toBe(false);
  expect(later.signal.aborted).toBe(false);
});

function stallSessionRead() {
  vi.useFakeTimers();
  const read = vi.spyOn(sessionRead, "prepareChatAbortSessionSnapshot");
  read.mockImplementationOnce(() => new Promise(() => {}));
  onTestFinished(() => {
    read.mockRestore();
    vi.useRealTimers();
  });
  return read;
}

it("acts on the running turn when the session store doesn't answer", async () => {
  const read = stallSessionRead();
  const { sessionKey, operation } = stuckSession("force-kill-hung-store");

  const killed = forceKillSession({ context: forceKillTestContext(), sessionKey, agentId: "main" });
  await vi.advanceTimersByTimeAsync(2_000);
  const { receipt } = await killed;

  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0]?.[0].pointRead).toBeUndefined();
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
  await vi.advanceTimersByTimeAsync(2_000);
  await rejected;

  expect(queued.abortSignal.aborted).toBe(false);
});
