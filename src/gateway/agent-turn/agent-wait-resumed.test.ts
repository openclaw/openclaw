import { afterEach, expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { recordResumedAgentRunReply } from "../../infra/resumed-agent-run-replies.js";
import { prepareExactAgentTurnWait } from "./agent-wait.js";

const chat = { sessionKey: "agent:main:main", sessionId: "main-session", agentId: "main" };
const runIds = [
  "yielded-run",
  "heartbeat",
  "wake",
  "unresumed-run",
  "first",
  "second",
  "third",
  "long-yield",
  "long-wake",
  "reused-run",
  "earlier-wake",
  "unrelated",
  "slow-yield",
  "slow-wake",
];

afterEach(() => {
  vi.useRealTimers();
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

function awaitedCommand(id: string) {
  const command = createProcessSessionFixture({ id, backgrounded: true });
  command.notifySessionTarget = { ...chat, generation: "origin" };
  addSession(command);
  return command;
}

function answer(runId: string, resumesRunId: string, text: string) {
  runTurn(runId, { terminalReply: { disposition: "visible", text } }, resumesRunId)();
  recordResumedAgentRunReply(runId, [{ text }]);
}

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
    answer("wake", "yielded-run", "RESULT=42");

    await expect(waiting).resolves.toMatchObject({
      result: { runId: "wake", status: "ok", payloads: [{ text: "RESULT=42" }] },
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
    answer("third", "second", "RESULT=42");

    await expect(waiting).resolves.toMatchObject({
      result: { runId: "third", status: "ok", payloads: [{ text: "RESULT=42" }] },
    });
  } finally {
    for (const command of commands) {
      markExited(command, 0, null, "completed");
      deleteSession(command.id);
    }
  }
});

it("returns the resumed run's full reply and media, not the shortened summary", async () => {
  const command = awaitedCommand("resumed-wait-report");
  try {
    const endYield = runTurn("yielded-run", { yielded: true });
    await markProcessAwaitedByYield(command, "yielded-run");
    endYield();
    const report = `${"line of the build report\n".repeat(250)}RESULT=42`;
    const payloads = [{ text: report, mediaUrls: ["file:///tmp/build-chart.png"] }];

    const waiting = waitResumed(5_000);
    runTurn("wake", { terminalReply: { disposition: "visible", text: report } }, "yielded-run")();
    await Promise.resolve();
    recordResumedAgentRunReply("wake", payloads);

    expect(report.length).toBeGreaterThan(4_096);
    await expect(waiting).resolves.toMatchObject({
      result: {
        runId: "wake",
        status: "ok",
        payloads,
        terminalReply: { text: expect.not.stringContaining("RESULT=42") },
      },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("still finds the running command after another turn evicts the yielded run from the cache", async () => {
  vi.useFakeTimers();
  const command = awaitedCommand("resumed-wait-long-build");
  try {
    const endYield = runTurn("long-yield", { yielded: true });
    await markProcessAwaitedByYield(command, "long-yield");
    endYield();

    const firstSlice = waitResumed(10 * 60_000 + 1, "long-yield");
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    await expect(firstSlice).resolves.toMatchObject({
      result: { runId: "long-yield", status: "timeout" },
    });
    runTurn("unrelated", { terminalReply: { disposition: "visible", text: "Other work." } })();

    const secondSlice = waitResumed(10 * 60_000, "long-yield");
    await vi.advanceTimersByTimeAsync(60_000);
    answer("long-wake", "long-yield", "RESULT=42");
    await vi.advanceTimersByTimeAsync(0);

    await expect(secondSlice).resolves.toMatchObject({
      result: { runId: "long-wake", status: "ok", payloads: [{ text: "RESULT=42" }] },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("forgets which run resumed a run id once that id starts a new run", async () => {
  runTurn("reused-run", { yielded: true })();
  answer("earlier-wake", "reused-run", "An earlier answer.");

  runTurn("reused-run", { yielded: true })();

  await expect(waitResumed(5_000, "reused-run")).resolves.toMatchObject({
    result: { runId: "reused-run", status: "ok", yielded: true },
  });
});

it("returns the full reply when the wait names the resuming run itself", async () => {
  const command = awaitedCommand("resumed-wait-slow-build");
  try {
    const endYield = runTurn("slow-yield", { yielded: true });
    await markProcessAwaitedByYield(command, "slow-yield");
    endYield();
    const endWake = runTurn("slow-wake", {}, "slow-yield");

    await expect(waitResumed(0, "slow-yield")).resolves.toMatchObject({
      result: { runId: "slow-wake", status: "timeout" },
    });
    const waiting = waitResumed(5_000, "slow-wake");
    endWake();
    recordResumedAgentRunReply("slow-wake", [{ text: "RESULT=42 with the full report" }]);

    await expect(waiting).resolves.toMatchObject({
      result: {
        runId: "slow-wake",
        status: "ok",
        payloads: [{ text: "RESULT=42 with the full report" }],
      },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("does not hold a zero-timeout wait for a reply that is not recorded yet", async () => {
  const command = awaitedCommand("resumed-wait-probe");
  try {
    const endYield = runTurn("yielded-run", { yielded: true });
    await markProcessAwaitedByYield(command, "yielded-run");
    endYield();
    runTurn(
      "wake",
      { terminalReply: { disposition: "visible", text: "RESULT=42" } },
      "yielded-run",
    )();

    const { result } = await waitResumed(0);
    expect(result).toMatchObject({ runId: "wake", status: "ok" });
    expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty("payloads");
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});
