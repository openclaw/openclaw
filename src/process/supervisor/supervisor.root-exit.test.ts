import { afterEach, expect, it, vi } from "vitest";
import { restoreTimersAndMocks } from "../../test-utils/mock-cleanup.js";
import { createProcessAdapterEvents } from "./adapters/process-events.js";
import { createProcessSupervisor } from "./supervisor.js";
import { createStubChildAdapter } from "./supervisor.test-support.js";

const spawn = vi.hoisted(() => vi.fn());
// mock-isolation: This fixture controls root exit and output closure independently.
vi.mock("./adapters/child.js", () => ({ createChildAdapter: spawn }));

afterEach(restoreTimersAndMocks);

it
  .skipIf(process.platform === "win32")
  .each(["complete", "cancel-before-exit", "cancel-during-drain", "external", "internal"])(
  "bounds exec output without releasing cleanup or cancellation ownership (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    const events = createProcessAdapterEvents();
    const adapter = { ...createStubChildAdapter(), onExit: events.onExit };
    spawn.mockResolvedValue({ adapter, ready: Promise.resolve() });
    const supervisor = createProcessSupervisor();
    const run = await supervisor.spawn({
      mode: "child",
      argv: ["synthetic-command"],
      executionIntent: scenario === "internal" ? "gateway-internal" : "agent-tool",
      ...(scenario === "external" ? { cleanupOwnership: "external" } : {}),
      ...(scenario === "complete" ? { noOutputTimeoutMs: 200 } : {}),
    });
    const settled = vi.fn();
    void run.wait().then(settled);
    if (scenario === "cancel-before-exit") {
      run.cancel();
    }
    adapter.emitStdout("done\n");
    events.emitExit(7, null);
    if (scenario === "cancel-during-drain") {
      run.cancel();
    }
    try {
      for (const chunk of ["one\n", "two\n", "tail\n"]) {
        await vi.advanceTimersByTimeAsync(249);
        expect(settled).not.toHaveBeenCalled();
        adapter.emitStdout(chunk);
      }
      await vi.advanceTimersByTimeAsync(251);
      if (scenario === "complete") {
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            exitCode: 7,
            reason: "exit",
            stdout: "done\none\ntwo\ntail\n",
          }),
        );
        const activity = run.activity.lastOutputAtMs;
        adapter.emitStdout("late\n");
        expect(run.activity.lastOutputAtMs).toBe(activity);
        expect(adapter.killMock).not.toHaveBeenCalled();
        expect(adapter.disposeMock).not.toHaveBeenCalled();
      } else {
        expect(settled).not.toHaveBeenCalled();
      }
    } finally {
      adapter.settle(7);
      await run.wait();
      await supervisor.shutdown();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "stops waiting for a background child that keeps writing",
  async () => {
    vi.useFakeTimers();
    const events = createProcessAdapterEvents();
    const adapter = { ...createStubChildAdapter(), onExit: events.onExit };
    spawn.mockResolvedValue({ adapter, ready: Promise.resolve() });
    const supervisor = createProcessSupervisor();
    const run = await supervisor.spawn({
      mode: "child",
      argv: ["synthetic-command"],
      executionIntent: "agent-tool",
      timeoutMs: 500,
    });
    const settled = vi.fn();
    void run.wait().then(settled);
    events.emitExit(0, null);
    try {
      for (let elapsed = 0; elapsed < 1_050; elapsed += 50) {
        adapter.emitStdout("tick\n");
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ exitCode: 0, reason: "exit", timedOut: false }),
      );
      expect(adapter.killMock).not.toHaveBeenCalled();
    } finally {
      adapter.settle(0);
      await run.wait();
      await supervisor.shutdown();
    }
  },
);
