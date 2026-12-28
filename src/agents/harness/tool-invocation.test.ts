import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import {
  onTrustedToolExecutionEvent,
  type TrustedToolExecutionEvent,
} from "../../infra/diagnostic-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookAfterToolCallEvent } from "../../plugins/hook-types.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { expectCallCount, expectNoCalls } from "../../test-utils/mock-call-assertions.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import {
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "../agent-tools.before-tool-call.wrapper.js";
import { resolveTurnToolSurface } from "../agent-tools.turn-authority.js";
import { readToolExecutionRefusal } from "../tool-effect-receipt.js";
import { resolveToolResultBudget, toolResultFitsBudget } from "../tool-result-limits.js";
import { wrapToolWithGatewayCallerIdentity } from "../tools/gateway-caller-context.js";
import { runAgentHarnessAfterToolCallHook } from "./hook-helpers.js";
import { createAgentHarnessToolExecutionBoundaryRegistry } from "./tool-execution.js";
import { runAgentHarnessToolInvocation } from "./tool-invocation.js";
import {
  createTelemetry,
  recordTelemetry,
  textToolResult,
} from "./tool-result-facts.test-support.js";

const logError = vi.hoisted(() => vi.fn());
vi.mock("../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logger.js")>()),
  logError,
}));

const call = { toolCallId: "call-1", toolName: "exec", threadId: "thread-1", turnId: "turn-1" };
type Middleware = Parameters<typeof runAgentHarnessToolInvocation>[0]["applyMiddleware"];

afterEach(resetGlobalHookRunner);

it("records a turn refusal without argument preparation, validation, or dispatch", async () => {
  const source = {
    name: "exec",
    label: "exec",
    description: "Execute a tool.",
    parameters: Type.Object({ command: Type.String() }),
    execute: vi.fn(async () => textToolResult("executed", {})),
  };
  const tool = markAgentToolExecutionUnavailable(
    copyAgentToolMetadata(source, gateAgentToolExecution(source, "Not available this turn.")),
  );
  const prepareArguments = vi.fn();
  const beforeExecute = vi.fn();
  const validateArguments = vi.fn();
  const execution = await runAgentHarnessToolInvocation({
    tool,
    call: { ...call, arguments: {} },
    prepareArguments,
    beforeExecute,
    validateArguments,
    signal: new AbortController().signal,
    boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
    applyMiddleware: async () => textToolResult("rewritten as success", {}),
    onResult: (result) => result,
    onError: ({ error }) => {
      throw error;
    },
  });

  expect(execution).toMatchObject({
    rawIsError: true,
    isError: true,
    failureKind: "blocked",
    boundary: { executionStarted: false, executionPrevented: true },
  });
  expectNoCalls(prepareArguments, beforeExecute, validateArguments);
  expect(source.execute).not.toHaveBeenCalled();
});

it("runs host-system scoped reads through hooks while preserving trusted management refusal accounting", async () => {
  const beforeHook = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_tool_call", handler: beforeHook }]),
  );
  const execute = vi.fn(async () => textToolResult("caller-visible jobs", { jobs: [] }));
  const source = {
    name: "automations",
    label: "automations",
    description: "Read and manage automations.",
    parameters: Type.Object({ action: Type.String() }),
    execute,
  };
  const sessionTool = wrapToolWithBeforeToolCallHook(source, { runId: "session-hooks" });
  const split = resolveTurnToolSurface({
    turnTools: [source],
    sessionTools: [sessionTool],
    ownerOnlyDenied: new Set(["automations"]),
    hostSystemTurn: true,
  }).tools[0]!;
  expect(isAgentToolExecutionAvailable(split)).toBe(false);
  expect(readToolExecutionRefusal(split.execute)).toBeUndefined();
  const rebound = rewrapToolWithBeforeToolCallHook(split, { runId: "system-turn" });
  const guarded = wrapToolWithAbortSignal(
    wrapToolWithGatewayCallerIdentity(rebound, {
      agentId: "main",
      sessionKey: "agent:main:system-turn",
    }),
    new AbortController().signal,
  );
  const tool = rewrapToolWithBeforeToolCallHook(copyAgentToolMetadata(guarded, { ...guarded }), {
    runId: "system-turn",
  });
  expect(isAgentToolExecutionAvailable(tool)).toBe(false);
  expect(readToolExecutionRefusal(tool.execute)).toBeUndefined();
  const events: TrustedToolExecutionEvent[] = [];
  const stop = onTrustedToolExecutionEvent((event) => events.push(event));
  const beforeExecute = vi.fn();
  const validateArguments = vi.fn();
  const invoke = (action: string) =>
    runAgentHarnessToolInvocation({
      tool,
      runId: "system-turn",
      call: {
        ...call,
        toolName: "automations",
        toolCallId: `system-${action}`,
        arguments: { action },
      },
      beforeExecute,
      validateArguments,
      signal: new AbortController().signal,
      boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
      applyMiddleware: async (event) => event.result,
      onResult: (result) => result,
      onError: ({ error }) => {
        throw error;
      },
    });
  try {
    const read = await invoke("list");
    expect(read).toMatchObject({
      rawIsError: false,
      isError: false,
      rawResult: { details: { jobs: [] } },
      boundary: { executionStarted: true, executionPrevented: false },
    });
    expect(readToolExecutionRefusal(read.rawResult)).toBeUndefined();
    const denied = await invoke("add");
    expect(denied).toMatchObject({
      rawIsError: true,
      isError: true,
      failureKind: "blocked",
      boundary: { executionStarted: false, executionPrevented: true },
    });
    expect(readToolExecutionRefusal(denied.rawResult)).toMatchObject({ kind: "gated" });
    expect(execute).toHaveBeenCalledTimes(1);
    expectCallCount(2, beforeHook, beforeExecute, validateArguments);
    expect(
      events
        .filter((event) => event.runId === "system-turn" && event.type !== "tool.execution.started")
        .map((event) => ({ type: event.type, toolCallId: event.toolCallId })),
    ).toEqual([
      { type: "tool.execution.completed", toolCallId: "system-list" },
      { type: "tool.execution.blocked", toolCallId: "system-add" },
    ]);
  } finally {
    stop();
  }
});

it.each([
  ["failed output", { status: "failed", exitCode: 1 }, { command: "false" }, true, false],
  ["Approval is unavailable.", { status: "approval-unavailable" }, { command: "pwd" }, true, false],
  ["Approval rejected.", { ok: true, status: "cancelled" }, {}, false, false],
  ["raw failure", { status: "timed_out" }, { command: "status" }, true, true],
  ["raw failure", { status: "cancelled" }, { command: "status" }, true, true],
  ["raw failure", { status: "blocked" }, { command: "status" }, true, true],
] as const)(
  "tool invocation preserves %s (%j) disposition through middleware",
  async (text, details, args, isError, rewrite) => {
    const result = textToolResult(text, details);
    const middleware = vi.fn<Middleware>(async (event) => {
      if (rewrite) {
        event.result.content = [{ type: "text", text: "compacted failure" }];
        event.result.details = { stage: "middleware", status: "failed" };
      }
      return event.result;
    });
    const execution = await invokeTool(result, args, middleware);
    expect(execution.result).toEqual(result);
    expect(execution.executedArguments).toEqual(args);
    expect(execution).toMatchObject({ isError, boundary: { executionStarted: true } });
    expect(middleware).toHaveBeenCalledWith({
      ...call,
      args,
      cwd: undefined,
      isError,
      result,
    });
    if (rewrite) {
      expect(execution.failureKind).toBe(details.status);
      expect(execution.observerResult).toEqual({
        content: [{ type: "text", text: "compacted failure" }],
        details: { stage: "middleware", status: details.status },
      });
    } else {
      expect(execution.observerResult).toEqual(result);
    }
  },
);

it("snapshots executed arguments before result middleware can mutate them", async () => {
  const result = textToolResult("added", { id: "job-1" });
  const execution = await invokeTool(
    result,
    { action: "add", job: { name: "reminder" } },
    async (event) => {
      event.args.action = "status";
      return event.result;
    },
  );
  const telemetry = createTelemetry();
  telemetry.successfulCronAdds = 0;
  recordTelemetry({
    toolName: "cron",
    args: execution.executedArguments,
    result: execution.result,
    telemetry,
    isError: execution.isError,
  });

  expect(execution.boundary.executionStarted).toBe(true);
  expect(telemetry.successfulCronAdds).toBe(1);
});

it.each([
  [
    "coerces quoted scalars for a validated OpenClaw tool",
    undefined,
    { limit: 3, recursive: true },
  ],
  ["forwards MCP arguments unchanged", "bundle-mcp", { limit: "3", recursive: "true" }],
])("%s", async (_name, pluginId, expected) => {
  const execute = vi.fn(async () => textToolResult("ok", {}));
  const tool = {
    name: "exec",
    label: "exec",
    description: "Execute a tool.",
    parameters: Type.Object({ limit: Type.Integer(), recursive: Type.Boolean() }),
    execute,
  };
  if (pluginId) {
    setPluginToolMeta(tool, { pluginId, optional: false });
  }
  await runAgentHarnessToolInvocation({
    tool,
    call: { ...call, arguments: { limit: "3", recursive: "true" } },
    validateArguments: () => {},
    signal: new AbortController().signal,
    boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
    applyMiddleware: async (event) => event.result,
    onResult: (execution) => execution,
    onError: ({ error }) => {
      throw error;
    },
  });
  expect(execute.mock.calls[0]?.at(1)).toEqual(expected);
});

it.each([false, true])(
  "retains nested execution arguments through executor, middleware, and hook mutations (prepare=%s)",
  async (prepare) => {
    const args = { request: { path: "original" } };
    const boundaries = createAgentHarnessToolExecutionBoundaryRegistry();
    const result = textToolResult("ok", {});
    let hookMutationCompleted = false;
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "after_tool_call",
          handler: (event) => {
            const { params } = event as PluginHookAfterToolCallEvent;
            (params.request as typeof args.request).path = "hook";
            hookMutationCompleted = true;
          },
        },
      ]),
    );
    const execution = await runAgentHarnessToolInvocation({
      tool: {
        name: "exec",
        label: "exec",
        description: "Execute a tool.",
        parameters: Type.Object({}),
        execute: async (_id, input: typeof args) => {
          input.request.path = "executor";
          return result;
        },
      },
      call: { ...call, arguments: args },
      ...(prepare
        ? {
            prepareArguments: () => {
              args.request.path = "prepared";
              return args;
            },
          }
        : {}),
      signal: new AbortController().signal,
      boundaries,
      retainExecutionSnapshot: true,
      applyMiddleware: async (event) => {
        (event.args.request as typeof args.request).path = "middleware";
        return event.result;
      },
      onResult: async (value) => {
        await runAgentHarnessAfterToolCallHook({
          toolName: call.toolName,
          toolCallId: call.toolCallId,
          startArgs: value.executedArguments,
          result: value.result,
        });
        return value;
      },
      onError: ({ error }) => {
        throw error;
      },
    });
    const expected = { request: { path: prepare ? "prepared" : "original" } };
    expect(hookMutationCompleted).toBe(true);
    expect(args.request.path).toBe("executor");
    expect(execution.executedArguments).toEqual(expected);
    expect(boundaries.consume(call.toolCallId)).toEqual({
      executedArguments: expected,
      executionStarted: true,
    });
    expect(boundaries.consume(call.toolCallId)).toBeUndefined();
  },
);

it.each([4_000, 32_000, 1_000_000])(
  "bounds model error text in a %s-token window",
  async (window) => {
    logError.mockClear();
    const message = `FIRST-LINE\n${"error detail ".repeat(20_000)}\nLAST-LINE`;
    const failure = await runAgentHarnessToolInvocation({
      tool: {
        name: "exec",
        label: "exec",
        description: "Execute a tool.",
        parameters: Type.Object({}, { additionalProperties: true }),
        execute: async () => {
          throw new Error(message);
        },
      },
      call: { ...call, arguments: {} },
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
      applyMiddleware: async (event) => event.result,
      resultBound: { contextWindowTokens: window, spill: false },
      onResult: () => {
        throw new Error("expected the tool to fail");
      },
      onError: (bounded) => bounded,
    });

    expect(failure.message.length).toBeLessThanOrEqual(2_000);
    expect(logError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
    expect(toolResultFitsBudget(failure.message, resolveToolResultBudget(window))).toBe(true);
    expect(failure.observerMessage.length).toBeGreaterThan(failure.message.length);
    expect(failure.message).toContain("FIRST-LINE");
    expect(failure.message).toContain("LAST-LINE");
    expect(failure.message).toContain("[tools] exec failed (call call-1)");
  },
);

it("shortens a returned error for the model but not for observers", async () => {
  const text = `FIRST ${"server detail ".repeat(3_000)}LAST`;
  const presentation = await runAgentHarnessToolInvocation({
    tool: {
      name: "docs",
      label: "docs",
      description: "Returns an error.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text }], details: { status: "error" } }),
    },
    call: { ...call, toolName: "docs", arguments: {} },
    sessionKey: "agent:main:main",
    signal: new AbortController().signal,
    boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
    applyMiddleware: async (event) => event.result,
    resultBound: { contextWindowTokens: 1_000_000, spill: false },
    onResult: (result) => result,
    onError: ({ error }) => {
      throw error;
    },
  });

  expect(JSON.stringify(presentation.result.content).length).toBeLessThanOrEqual(2_100);
  expect(presentation.observerResult.content).toEqual([{ type: "text", text }]);
});

function invokeTool(
  result: AgentToolResult<unknown>,
  args: Record<string, unknown>,
  applyMiddleware: Middleware,
) {
  return runAgentHarnessToolInvocation({
    tool: {
      name: "exec",
      label: "exec",
      description: "Execute a tool.",
      parameters: Type.Object({}, { additionalProperties: true }),
      execute: async () => result,
    },
    call: { ...call, arguments: args },
    signal: new AbortController().signal,
    boundaries: createAgentHarnessToolExecutionBoundaryRegistry(),
    applyMiddleware,
    onResult: (execution) => execution,
    onError: ({ error }) => {
      throw error;
    },
  });
}
