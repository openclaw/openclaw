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
  "long-turn-yield",
  "long-turn-wake",
  "cancelled-yield",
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

it.each([
  [undefined, undefined, 30_000],
  [100, undefined, 100],
  [65_000, undefined, 65_000],
  [65_000, 200, 200],
] as const)(
  "uses the configured wait %s unless overridden with %s",
  async (agentWaitTimeoutMs, timeoutMs, expected) => {
    vi.useFakeTimers();
    const context = {
      dedupe: new Map(),
      getRuntimeConfig: () => ({ gateway: { agentWaitTimeoutMs } }),
    };
    const settled = vi.fn();
    const wait = prepareExactAgentTurnWait(context, { runId: "deadline-run", timeoutMs })
      .wait()
      .then(settled);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ result: { runId: "deadline-run", status: "timeout" } }),
    );
    await wait;
  },
);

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

    await expect(waitResumed(0)).resolves.toMatchObject({
      result: { runId: "wake", status: "ok", payloads: undefined },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("returns the full reply of a resumed run that itself ran longer than ten minutes", async () => {
  vi.useFakeTimers();
  const command = awaitedCommand("resumed-wait-long-turn");
  try {
    const endYield = runTurn("long-turn-yield", { yielded: true });
    await markProcessAwaitedByYield(command, "long-turn-yield");
    endYield();
    const endWake = runTurn("long-turn-wake", {}, "long-turn-yield");
    await vi.advanceTimersByTimeAsync(11 * 60_000);

    const waiting = waitResumed(5_000, "long-turn-wake");
    endWake();
    recordResumedAgentRunReply("long-turn-wake", [{ text: "RESULT=42 with the full report" }]);
    await vi.advanceTimersByTimeAsync(0);

    await expect(waiting).resolves.toMatchObject({
      result: { runId: "long-turn-wake", payloads: [{ text: "RESULT=42 with the full report" }] },
    });
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("ends the wait when an evicted yield's command is cancelled without a wake", async () => {
  vi.useFakeTimers();
  const command = awaitedCommand("resumed-wait-cancelled");
  try {
    const endYield = runTurn("cancelled-yield", { yielded: true });
    await markProcessAwaitedByYield(command, "cancelled-yield");
    endYield();
    const firstSlice = waitResumed(10 * 60_000 + 1, "cancelled-yield");
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    await firstSlice;
    runTurn("unrelated", { terminalReply: { disposition: "visible", text: "Other work." } })();

    const secondSlice = waitResumed(10 * 60_000, "cancelled-yield");
    markExited(command, null, "SIGTERM", "killed");
    await vi.advanceTimersByTimeAsync(0);

    await expect(secondSlice).resolves.toMatchObject({
      result: { runId: "cancelled-yield", status: "ok", yielded: true },
    });
  } finally {
    deleteSession(command.id);
  }
});
