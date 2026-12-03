import type {
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeTurnResult,
} from "@openclaw/acp-core/runtime/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { SESSION_WATCHDOG_QUIET_TOOL_MS } from "../../sessions/session-controller.watchdog-state.js";
import { createSessionControllerWatchdog } from "../../sessions/session-controller.watchdog.js";
import { consumeAcpTurnStream, createAcpTurnProgressReporter } from "./manager.turn-stream.js";

describe("ACP prompt notification settlement", () => {
  it("joins an accepted prompt notification before publishing a completed result", async () => {
    const binding = createDeferred();
    const entered = createDeferred();
    const result = createDeferred<AcpRuntimeTurnResult>();
    const handle: AcpRuntimeHandle = {
      sessionKey: "agent:main:acp:binding",
      backend: "fixture",
      runtimeSessionName: "binding",
    };
    const runtime: AcpRuntime = {
      ensureSession: async () => handle,
      async *runTurn() {},
      startTurn: (input) => ({
        requestId: input.requestId,
        promptStarted: Promise.resolve(),
        events: (async function* () {})(),
        result: result.promise,
        cancel: async () => {},
        closeStream: async () => {},
      }),
      cancel: async () => {},
      close: async () => {},
    };
    const onEvent = vi.fn();
    let settled = false;
    const operation = consumeAcpTurnStream({
      runtime,
      turn: { handle, text: "fixture", mode: "prompt", requestId: "binding" },
      eventGate: { open: true },
      onPromptStarted: async () => {
        entered.resolve();
        await binding.promise;
      },
      onEvent,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    try {
      await entered.promise;
      result.resolve({ status: "completed" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      result.resolve({ status: "completed" });
      binding.resolve();
      await operation;
    }
    await expect(operation).resolves.toEqual({ sawOutput: false, terminalStatus: "completed" });
    expect(onEvent).toHaveBeenCalledWith({ type: "done", status: "completed" });
  });
});

describe("createAcpTurnProgressReporter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createWatchdogFixture(startedAtMs = 0) {
    const watchdog = createSessionControllerWatchdog({
      startedAtMs,
      isCurrent: () => true,
      readPhase: () => "active",
      requestStop: () => "settled",
      expireCleanup: () => "settled",
    });
    const attempt = watchdog.attachAttempt({ assertCurrent() {} });
    return { watchdog, attempt };
  }

  it("registers active ACP tools once per toolCallId and bounds quiet-tool lifetime despite repeated updates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { watchdog, attempt } = createWatchdogFixture(1_000);
    const controller = new AbortController();
    const report = createAcpTurnProgressReporter(attempt, controller.signal);

    vi.setSystemTime(10_000);
    report({
      type: "tool_call",
      toolCallId: "call-1",
      status: "pending",
      kind: "execute",
      text: "starting",
    });
    vi.setSystemTime(300_000);
    report({
      type: "tool_call",
      toolCallId: "call-1",
      status: "in_progress",
      kind: "execute",
      text: "still running",
    });
    vi.setSystemTime(600_000);
    report({
      type: "tool_call",
      toolCallId: "call-1",
      text: "omitted status update",
    });

    expect(watchdog.snapshot().semanticProgressAtMs).toBe(1_000);
    expect(watchdog.snapshot().tools).toEqual([
      {
        toolName: "acp:execute",
        toolCallId: "call-1",
        startedAtMs: 10_000,
        explicitDeadlineAtMs: undefined,
        deadlineAtMs: 10_000 + SESSION_WATCHDOG_QUIET_TOOL_MS,
      },
    ]);
    expect(watchdog.decide(10_000 + SESSION_WATCHDOG_QUIET_TOOL_MS - 1).action).toBe("observe");
    expect(watchdog.decide(10_000 + SESSION_WATCHDOG_QUIET_TOOL_MS)).toMatchObject({
      action: "stop",
      reason: "semantic_stall",
    });
    watchdog.close();
  });

  it("ends active tools on terminal status, ignores late replays, and supports terminal-only events", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { watchdog, attempt } = createWatchdogFixture(0);
    const controller = new AbortController();
    const report = createAcpTurnProgressReporter(attempt, controller.signal);

    // Unidentified tool_call events must neither open active tools nor fabricate progress.
    report({ type: "tool_call", status: "in_progress", text: "missing id" });
    report({ type: "tool_call", toolCallId: "   ", status: "completed", text: "blank id" });
    expect(watchdog.snapshot().tools).toEqual([]);
    expect(watchdog.snapshot().semanticProgressAtMs).toBe(0);

    // Active tool completes and clears from watchdog.
    vi.setSystemTime(5_000);
    report({ type: "tool_call", toolCallId: "call-1", status: "in_progress", text: "running" });
    expect(watchdog.snapshot().tools).toMatchObject([
      { toolName: "acp:tool", toolCallId: "call-1" },
    ]);

    vi.setSystemTime(20_000);
    report({ type: "tool_call", toolCallId: "call-1", status: "failed", text: "failed" });
    expect(watchdog.snapshot().tools).toEqual([]);
    expect(watchdog.snapshot().semanticProgressAtMs).toBe(20_000);
    expect(watchdog.snapshot().lastProgressReason).toBe("acp:tool_completed");

    // Late in_progress or duplicate terminal replay for call-1 must not reopen or advance progress.
    vi.setSystemTime(50_000);
    report({ type: "tool_call", toolCallId: "call-1", status: "in_progress", text: "late replay" });
    report({ type: "tool_call", toolCallId: "call-1", status: "completed", text: "dup terminal" });
    expect(watchdog.snapshot().tools).toEqual([]);
    expect(watchdog.snapshot().semanticProgressAtMs).toBe(20_000);

    // Terminal-only tool_call without prior start still records completion progress.
    vi.setSystemTime(80_000);
    report({ type: "tool_call", toolCallId: "call-2", status: "cancelled", text: "cancelled" });
    expect(watchdog.snapshot().tools).toEqual([]);
    expect(watchdog.snapshot().semanticProgressAtMs).toBe(80_000);

    // Dangling tool is cleaned up without fabricating semantic progress when the attempt closes.
    vi.setSystemTime(90_000);
    report({ type: "tool_call", toolCallId: "call-3", kind: "read", text: "reading" });
    expect(watchdog.snapshot().tools).toMatchObject([
      { toolName: "acp:read", toolCallId: "call-3" },
    ]);
    attempt.close();
    expect(watchdog.snapshot().tools).toEqual([]);
    expect(watchdog.snapshot().semanticProgressAtMs).toBe(80_000);
    watchdog.close();
  });
});
