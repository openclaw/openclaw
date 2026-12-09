import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { AsyncWorkScope, trackAsyncWork } from "../../../shared/async-work-scope.js";
import { AgentRunTerminalOutcomeError } from "../../agent-run-terminal-error.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import {
  callGatewayToolMock,
  createComputerTool,
  listNodesMock,
  macComputerNode,
  resetComputerToolMocks,
  v2Descriptor,
} from "../../tools/computer-tool.test-helpers.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";
const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:triage:cleanup");

it("closes the paired execution before completion without draining unrelated work", async () => {
  resetComputerToolMocks();
  listNodesMock.mockResolvedValue([
    macComputerNode({ computerUse: v2Descriptor(["list_windows"]) }),
  ]);
  let tool: ReturnType<typeof createComputerTool> | undefined;
  const ordinaryCleanup = vi.fn(async () => {});
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    options?.registerRunCleanup?.(ordinaryCleanup);
    tool = createComputerTool(options);
    return [tool];
  });
  const background = createDeferred();
  const owner = new AsyncWorkScope();
  try {
    const result = await owner.run(() =>
      runAttempt({
        attemptOverrides: { disableTools: false },
        sessionPrompt: async () => {
          void trackAsyncWork(() => background.promise);
          await expectDefined(tool, "computer").execute("observe", {
            node: "mac-1",
            action: "list_windows",
          });
        },
      }),
    );
    expect(result.terminal).toEqual({ kind: "ok" });
    const actions = callGatewayToolMock.mock.calls.map((call) => call[2].params);
    expect(actions).toEqual([
      { action: "list_windows", executionId: expect.any(String) },
      { action: "__close_execution", executionId: actions[0]?.executionId, reason: "completion" },
    ]);
    expect(ordinaryCleanup).not.toHaveBeenCalled();
  } finally {
    background.resolve();
    await owner.drain();
  }
  expect(ordinaryCleanup).toHaveBeenCalledOnce();
});

it("reports an owned close failure without abandoning retained cleanup", async () => {
  const failure = new Error("owned desktop close failed");
  const background = createDeferred();
  const ordinary = vi.fn(async () => {});
  const owner = new AsyncWorkScope();
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    const register = expectDefined(options?.registerRunCleanup, "cleanup registrar");
    register(async () => {
      throw failure;
    }, "before-result");
    register(ordinary);
    return [];
  });
  try {
    await expect(
      owner.run(() =>
        runAttempt({
          attemptOverrides: { disableTools: false },
          sessionPrompt: async () => {
            void trackAsyncWork(() => background.promise);
          },
        }),
      ),
    ).rejects.toBe(failure);
    expect(ordinary).not.toHaveBeenCalled();
  } finally {
    background.resolve();
    await owner.drain();
  }
  expect(ordinary).toHaveBeenCalledOnce();
});

it.each(["projection", "construction"])("joins cleanup after %s fails", async (stage) => {
  const cleanupFails = stage === "construction";
  const preparationError = new Error("tool preparation failed");
  const held = createDeferred();
  const started = createDeferred();
  const cleanupScope = createAgentCleanupScope();
  let toolSignal: AbortSignal | undefined;
  const cleanup = vi.fn(async (_reason: string) => {
    started.resolve();
    await held.promise;
    if (cleanupFails) {
      throw new Error("registered resource teardown failed");
    }
  });
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    toolSignal = options?.abortSignal;
    expectDefined(options?.registerRunCleanup, "cleanup registrar")(cleanup);
    if (stage === "construction") {
      throw preparationError;
    }
    return [
      {
        get name(): string {
          throw preparationError;
        },
      },
    ];
  });
  const attempt = cleanupScope.run(() =>
    runAttempt({
      sessionKey: "agent:main:triage:failed-tool-preparation",
      attemptOverrides: {
        oneShotCliRun: true,
        disableTools: false,
      },
    }),
  );
  const settled = vi.fn();
  const result = attempt.catch(() => {}).finally(settled);
  try {
    expect(
      await Promise.race([
        started.promise.then(() => "cleanup-started"),
        result.then(() => "settled"),
      ]),
    ).toBe("cleanup-started");
    expect(settled).not.toHaveBeenCalled();
    expect(toolSignal?.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("error");
    held.resolve();
    await expect(attempt).rejects.toBe(preparationError);
    expect(cleanupScope.outcome).toBe(cleanupFails ? "uncertain" : "closed");
    expect(hoisted.createAgentSessionMock).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    await result;
  }
});

it.each([undefined, "before-result"] as const)(
  "bounds %s one-shot cleanup after a completed turn",
  async (timing) => {
    const held = createDeferred();
    const started = createDeferred();
    const cleanupScope = createAgentCleanupScope();
    hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
      const register = expectDefined(options?.registerRunCleanup, "cleanup");
      register(async () => {
        started.resolve();
        await held.promise;
      }, timing);
      return [];
    });
    const attempt = cleanupScope.run(() =>
      runAttempt({
        sessionPrompt: async () => {
          vi.useFakeTimers();
        },
        attemptOverrides: { oneShotCliRun: true, disableTools: false },
      }),
    );
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cleanupScope.outcome).toBe("uncertain");
      expect((await attempt).terminal).toEqual({ kind: "ok" });
    } finally {
      held.resolve();
      await attempt;
      vi.useRealTimers();
    }
  },
);

it("preserves a run-budget timeout when abort blocks prompt submission", async () => {
  const pendingEvents = createDeferred();
  const baseSubscribe = expectDefined(
    hoisted.subscribeEmbeddedAgentSessionMock.getMockImplementation(),
    "embedded subscription mock",
  );
  hoisted.subscribeEmbeddedAgentSessionMock.mockImplementation((params) => ({
    ...baseSubscribe(params),
    waitForPendingEvents: async () => await pendingEvents.promise,
  }));

  const result = await runAttempt({
    sessionKey: "agent:main:telegram:direct:timeout",
    sessionPrompt: async () => {},
    attemptOverrides: {
      timeoutMs: 20,
      onAttemptTimeout: () => pendingEvents.resolve(),
    },
  });

  expect(result.terminal).toMatchObject({ kind: "timeout" });
});

it("classifies timeout during pending LSP acquisition through the full attempt", async () => {
  const bundle = await import("../../agent-bundle-lsp-runtime.js");
  const acquired = createDeferred();
  const acquisition = createDeferred<never>();
  void acquisition.promise.catch(() => {});
  const controller = new AbortController();
  const reason = new Error("LSP preparation timeout");
  reason.name = "TimeoutError";
  vi.spyOn(bundle, "createBundleLspToolRuntime").mockImplementationOnce(({ abortSignal }) => {
    const onAbort = () => acquisition.reject(abortSignal?.reason);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (abortSignal?.aborted) {
      onAbort();
    }
    acquired.resolve();
    return acquisition.promise.finally(() => abortSignal?.removeEventListener("abort", onAbort));
  });
  const cleanup = vi.fn(async (_reason: string) => {});
  hoisted.createOpenClawCodingToolsMock.mockImplementation((options) => {
    options?.registerRunCleanup?.(cleanup);
    return [createStubTool("read")];
  });
  const outcome = runAttempt({
    sessionKey: "agent:main:lsp-acquisition-timeout",
    attemptOverrides: { abortSignal: controller.signal, disableTools: false },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await awaitGateBeforeSettlement(
      acquired.promise,
      outcome,
      "Attempt completed before LSP acquisition",
    );
    controller.abort(reason);
    const error = await outcome;
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("timeout");
    expect(error).toBeInstanceOf(AgentRunTerminalOutcomeError);
    expect(error).toMatchObject({ cause: reason, terminalOutcome: { status: "timeout" } });
    expect(hoisted.createAgentSessionMock).not.toHaveBeenCalled();
  } finally {
    acquisition.reject(reason);
    await outcome;
  }
});
