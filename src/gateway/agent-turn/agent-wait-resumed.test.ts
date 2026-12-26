import { afterEach, expect, it } from "vitest";
import {
  addSession,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { prepareExactAgentTurnWait } from "./agent-wait.js";

const chat = { sessionKey: "agent:main:main", sessionId: "main-session", agentId: "main" };
const runIds = ["yielded-run", "heartbeat", "wake", "unresumed-run", "first", "second", "third"];

afterEach(() => {
  for (const runId of runIds) {
    clearAgentRunContext(runId);
  }
});

function runTurn(runId: string, end: Record<string, unknown>, resumesRunId?: string) {
  registerAgentRunContext(runId, { ...chat, ...(resumesRunId ? { resumesRunId } : {}) });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: Date.now() } });
  return () => emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", ...end } });
}

const waitResumed = (timeoutMs: number, runId = "yielded-run") =>
  prepareExactAgentTurnWait({ dedupe: new Map() }, { runId, resumed: true, timeoutMs }).wait();

it("waits for the run that resumes a command yield, not other runs in the session", async () => {
  const command = createProcessSessionFixture({ id: "resumed-wait-build", backgrounded: true });
  command.notifySessionTarget = { ...chat, generation: "origin" };
  addSession(command);
  try {
    const endYield = runTurn("yielded-run", { yielded: true });
    await markProcessAwaitedByYield(command, "yielded-run");
    endYield();

    await expect(waitResumed(0)).resolves.toMatchObject({
      result: { runId: "yielded-run", status: "timeout" },
    });
    const waiting = waitResumed(5_000);
    runTurn("heartbeat", { terminalReply: { disposition: "visible", text: "HEARTBEAT_OK" } })();
    runTurn(
      "wake",
      { terminalReply: { disposition: "visible", text: "RESULT=42" } },
      "yielded-run",
    )();

    await expect(waiting).resolves.toMatchObject({
      result: {
        runId: "wake",
        status: "ok",
        terminalReply: { disposition: "visible", text: "RESULT=42" },
      },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("returns the yielded run itself when no command will resume it", async () => {
  runTurn("unresumed-run", { yielded: true })();

  await expect(waitResumed(5_000, "unresumed-run")).resolves.toMatchObject({
    result: { runId: "unresumed-run", status: "ok", yielded: true },
  });
});

it("follows a resumed run that is still running and then yields to another command", async () => {
  const commands = ["first-build", "second-build"].map((id) => {
    const command = createProcessSessionFixture({ id, backgrounded: true });
    command.notifySessionTarget = { ...chat, generation: "origin" };
    addSession(command);
    return command;
  });
  try {
    const endFirst = runTurn("first", { yielded: true });
    await markProcessAwaitedByYield(commands[0]!, "first");
    endFirst();
    const endSecond = runTurn("second", { yielded: true }, "first");

    const waiting = waitResumed(5_000, "second");
    await markProcessAwaitedByYield(commands[1]!, "second");
    endSecond();
    runTurn("third", { terminalReply: { disposition: "visible", text: "RESULT=42" } }, "second")();

    await expect(waiting).resolves.toMatchObject({
      result: { runId: "third", status: "ok", terminalReply: { text: "RESULT=42" } },
    });
  } finally {
    for (const command of commands) {
      markExited(command, 0, null, "completed");
      deleteSession(command.id);
    }
  }
});
