import { Type } from "typebox";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  bindShellResultObservation,
  shellCallReceipt,
  shellCallResultKey,
  type ShellCallReceipt,
} from "../../../config/sessions/transcript-shell-receipt.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import {
  isNestedToolActivityResultOmitted,
  readNestedToolActivity,
} from "../../../sessions/nested-tool-activity.js";
import { appendOutput } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { dispatchNodeSystemRun } from "../../bash-tools.exec-host-node-phases.js";
import { buildExecExitOutcome } from "../../bash-tools.exec-output.js";
import { buildExecForegroundResult } from "../../bash-tools.exec-support.js";
import { collectFinishedProcess } from "../../bash-tools.process.js";
import { createSubscribedSessionHarness } from "../../embedded-agent-subscribe.e2e-harness.js";
import type { AgentToolResult } from "../../runtime/index.js";
import { SessionManager } from "../../sessions/index.js";
import {
  bindShellProcess,
  markShellCallResult,
  markShellPollResult,
} from "../../shell-call-receipt.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { consumeToolReadReceipt, markToolExecutionRefused } from "../../tool-effect-receipt.js";
import { readToolResultDetails } from "../../tool-result-error.js";
import { ToolSearchRuntime } from "../../tool-search-runtime.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
  type ToolSearchCatalogToolExecutor,
} from "../../tool-search.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { readAttemptNestedToolActivity } from "./attempt-nested-tool-activity.js";
import { createSubscribedToolSearchExecutor } from "./attempt-tool-search-executor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["accepted", "rejected", "superseded"] as const)(
  "retains effect evidence and returns the real result for %s activity",
  async (outcome) => {
    const manager = SessionManager.inMemory();
    const append = manager.appendMessageAsync.bind(manager);
    const reachedAppend = Promise.withResolvers<void>();
    const releaseAppend = Promise.withResolvers<void>();
    const persistenceError = new Error("activity persistence failed");
    const rejected = outcome === "rejected";
    vi.spyOn(manager, "appendMessageAsync").mockImplementation(async (...args) => {
      reachedAppend.resolve();
      await releaseAppend.promise;
      if (rejected) {
        throw persistenceError;
      }
      return append(...args);
    });
    const terminalEvents: string[] = [];
    const committed = () =>
      manager
        .getEntries()
        .some(
          (entry) => entry.type === "message" && Boolean(readNestedToolActivity(entry.message)),
        );
    const { subscription } = createSubscribedSessionHarness({
      runId: "nested-commit-" + outcome,
      onAgentEvent: (event) => {
        if (
          (event.stream === "tool" && event.data.phase === "result") ||
          (event.stream === "item" && event.data.phase === "end")
        ) {
          terminalEvents.push(`${event.stream}:${committed()}`);
        }
      },
    });
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Wrote synthetic result" }],
      details: {},
    }));
    const tool: AnyAgentTool = {
      ...createStubTool("write"),
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute,
    };
    let current = true;
    const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
    const executor = createSubscribedToolSearchExecutor({
      attempt: { runId: "nested-commit-" + outcome, sessionKey: "key" },
      runSignal: new AbortController().signal,
      sessionManager: manager,
      subscription,
      isCurrent: () => current,
      isReplaySafeTool: () => false,
      nestedToolActivityState,
    });
    try {
      const completion = executor({
        tool,
        toolName: "write",
        toolId: "openclaw:core:write",
        source: "openclaw",
        sourceName: "core",
        toolCallId: "nested-write",
        parentToolCallId: "outer-code-mode",
        input: { path: "synthetic.txt", content: "result" },
        acceptResultBeforeProjection: async (result) => result,
      });
      const settled = completion.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      await reachedAppend.promise;
      expect(subscription.getReplayState()).toMatchObject({
        replayInvalid: true,
        hadPotentialSideEffects: true,
      });
      expect(subscription.toolMetas).toMatchObject([
        { toolCallId: "nested-write", parentToolCallId: "outer-code-mode", isError: false },
      ]);
      expect(terminalEvents).toEqual([]);
      if (outcome === "superseded") {
        current = false;
      }
      releaseAppend.resolve();
      expect(await settled).toHaveProperty("result");
      expect(subscription.getReplayState().replayInvalid).toBe(true);
      expect(terminalEvents).toEqual(
        outcome === "accepted"
          ? ["item:true", "tool:true"]
          : rejected
            ? ["item:false", "tool:false"]
            : [],
      );
      expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject(
        rejected ? [] : [{ details: { toolCallId: "nested-write", toolName: "write" } }],
      );
      expect([...nestedToolActivityState.successfulToolNames]).toEqual(rejected ? [] : ["write"]);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      releaseAppend.resolve();
      subscription.unsubscribe();
    }
  },
);

it("reads back nested activity that a hidden coordination turn stored without display", async () => {
  const manager = SessionManager.inMemory();
  const append = manager.appendMessageAsync.bind(manager);
  vi.spyOn(manager, "appendMessageAsync").mockImplementation(async (message, ...rest) =>
    append({ ...message, display: false } as typeof message, ...rest),
  );
  const { subscription } = createSubscribedSessionHarness({ runId: "hidden-run" });
  const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
  const executor = createSubscribedToolSearchExecutor({
    attempt: { runId: "hidden-run", sessionKey: "key" },
    runSignal: new AbortController().signal,
    sessionManager: manager,
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState,
  });
  try {
    await executor({
      tool: {
        ...createStubTool("sessions_send"),
        execute: async () => ({ content: [{ type: "text" as const, text: "sent" }], details: {} }),
      },
      toolName: "sessions_send",
      toolId: "openclaw:core:sessions_send",
      source: "openclaw",
      sourceName: "core",
      toolCallId: "nested-send",
      input: { sessionKey: "agent:main:child", message: "ACK" },
      acceptResultBeforeProjection: async (result) => result,
    });
    expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject([
      { details: { toolCallId: "nested-send", toolName: "sessions_send" } },
    ]);
  } finally {
    subscription.unsubscribe();
  }
});

const LONG_PROVIDER_CALL_ID = `call_${"x".repeat(4_000)}`;

it("returns a nested tool's real result when the provider's parent call id is long", async () => {
  const manager = SessionManager.inMemory();
  const { subscription } = createSubscribedSessionHarness({ runId: "long-parent-run" });
  const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
  const execute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "sent" }],
    details: {},
  }));
  const executor = createSubscribedToolSearchExecutor({
    attempt: { runId: "long-parent-run", sessionKey: "key" },
    runSignal: new AbortController().signal,
    sessionManager: manager,
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState,
  });
  try {
    const result = await executor({
      tool: { ...createStubTool("sessions_send"), execute },
      toolName: "sessions_send",
      toolId: "openclaw:core:sessions_send",
      source: "openclaw",
      sourceName: "core",
      toolCallId: "nested-send",
      parentToolCallId: LONG_PROVIDER_CALL_ID,
      input: { sessionKey: "agent:main:child", message: "ACK" },
      acceptResultBeforeProjection: async (accepted) => accepted,
    });
    expect(result).toMatchObject({ content: [{ type: "text", text: "sent" }] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject([
      { details: { toolCallId: "nested-send", parentToolCallId: LONG_PROVIDER_CALL_ID } },
    ]);
  } finally {
    subscription.unsubscribe();
  }
});

it("reads back a stored nested activity whose parent call id is long", () => {
  const stored = {
    role: "custom",
    customType: "openclaw.nested-tool.v1",
    display: true,
    excludeFromContext: true,
    content: "",
    details: {
      runId: "run",
      scopeId: "scope",
      afterEntryId: null,
      startOrder: 0,
      parentToolCallId: LONG_PROVIDER_CALL_ID,
      toolCallId: "nested-send",
      toolName: "sessions_send",
      input: {},
      result: { content: [{ type: "text", text: "sent" }] },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    },
    timestamp: 1,
  };
  expect(readNestedToolActivity(stored)?.details.parentToolCallId).toBe(LONG_PROVIDER_CALL_ID);
});

function createReadContext(
  tools: AnyAgentTool[],
  wrap: (native: ToolSearchCatalogToolExecutor) => ToolSearchCatalogToolExecutor = (native) =>
    native,
) {
  const runId = "read-evidence";
  const { subscription } = createSubscribedSessionHarness({ runId });
  const catalogRef = createToolSearchCatalogRef();
  onTestFinished(() => {
    subscription.unsubscribe();
    clearToolSearchCatalog({ catalogRef });
  });
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  const native = createSubscribedToolSearchExecutor({
    attempt: { runId },
    runSignal: new AbortController().signal,
    sessionManager: SessionManager.inMemory(),
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState: { scopeId: "reads", successfulToolNames: new Set() },
  });
  return { runId, catalogRef, executeTool: wrap(native) };
}

function createReadRuntime(...args: Parameters<typeof createReadContext>) {
  return new ToolSearchRuntime(createReadContext(...args), resolveToolSearchConfig());
}

it("counts only the invocation and result accepted by the subscribed executor", async () => {
  const result = { content: [], details: { state: "read_completed" } };
  const read = { ...createStubTool("read"), execute: async () => result };
  let route: "custom" | "copy-call" | "copy-result" | "native" = "custom";
  const runtime = createReadRuntime([read, createStubTool("write")], (native) => async (call) => {
    if (route === "custom") {
      expect(call).not.toHaveProperty("onReadCompleted");
      return await call.acceptResultBeforeProjection(result);
    }
    const accepted = await native(route === "copy-call" ? { ...call } : call);
    return route === "copy-result" ? { ...accepted } : accepted;
  });
  await runtime.call("write");
  await runtime.call("read");
  for (route of ["copy-call", "copy-result", "native"] as const) {
    await runtime.call("read");
    expect(runtime.completedReadCalls, route).toBe(route === "native" ? 1 : 0);
  }
});

it("rejects unsuccessful or unfinished reads on either side of result middleware", async () => {
  const ok = { content: [], details: { status: "ok" } };
  let raw: AgentToolResult<unknown> = ok;
  let presented: AgentToolResult<unknown> = ok;
  const registry = createEmptyPluginRegistry();
  const handler = () => ({ result: presented });
  registry.agentToolResultMiddlewares.push({
    pluginId: "read-display",
    source: "test",
    runtimes: ["openclaw"],
    handler,
    rawHandler: handler,
  });
  const runtime = createReadRuntime([{ ...createStubTool("read"), execute: async () => raw }]);
  await withPluginRuntimeRegistryScope(registry, async () => {
    for (const excluded of [
      { ...ok, isError: true },
      { ...ok, details: { status: "error" } },
      { ...ok, details: { async: true, status: "started" } },
      { ...ok, details: { status: "unknown" } },
      markToolExecutionRefused({ ...ok }, { kind: "gated", reason: "unavailable" }),
    ]) {
      raw = excluded;
      presented = ok;
      await runtime.call("read");
      raw = ok;
      presented = excluded;
      await runtime.call("read");
      expect(runtime.completedReadCalls).toBe(0);
    }
    raw = ok;
    presented = ok;
    await runtime.call("read");
    expect(runtime.completedReadCalls).toBe(1);
  });
});

async function createNodeShellResult(exitCode: number, receipt: ShellCallReceipt) {
  const result = await dispatchNodeSystemRun({
    invoke: async () => ({
      success: exitCode === 0,
      exitCode,
      stdout: "synthetic output",
      stderr: "",
    }),
    request: {
      command: "synthetic-command",
      workdir: "/workspace/synthetic",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
    },
    invokeWaitMs: 1_000,
    target: {
      nodeId: "synthetic-node",
      argv: ["synthetic-command"],
      env: undefined,
      supportsSystemRunPrepare: false,
    },
  });
  return markShellCallResult(result, receipt);
}

function createPolledShellResult(exitCode: number, receipt: ShellCallReceipt) {
  const session = createProcessSessionFixture({
    id: `synthetic-${receipt.callId}`,
    cwd: "/workspace/synthetic",
  });
  session.exited = true;
  session.exitCode = exitCode;
  session.exitReason = "exit";
  session.terminalStatus = exitCode === 0 ? "completed" : "failed";
  appendOutput(session, "stdout", "synthetic output");
  bindShellProcess(session, { ...receipt, callId: "synthetic-originating-exec" });
  const { text, details } = collectFinishedProcess(session, undefined, {});
  return markShellPollResult(
    { content: [{ type: "text" as const, text }], details },
    session,
    receipt.callId,
  );
}

function createShellRuntime(
  options: {
    toolName?: "exec" | "process";
    produce?: (
      exitCode: number,
      receipt: ShellCallReceipt,
    ) => AgentToolResult<unknown> | Promise<AgentToolResult<unknown>>;
    raw?: (result: AgentToolResult<unknown>, callId: string) => AgentToolResult<unknown>;
    present?: (
      result: AgentToolResult<unknown>,
    ) => AgentToolResult<unknown> | Promise<AgentToolResult<unknown>>;
    wrap?: (native: ToolSearchCatalogToolExecutor) => ToolSearchCatalogToolExecutor;
  } = {},
) {
  const runId = "shell-observation";
  const manager = SessionManager.inMemory();
  const { subscription } = createSubscribedSessionHarness({ runId });
  const catalogRef = createToolSearchCatalogRef();
  const keys: string[] = [];
  const toolName = options.toolName ?? "exec";
  let current = true;
  const tool = {
    ...createStubTool(toolName),
    execute: async (callId: string, input: { exitCode?: number }) => {
      const receipt = shellCallReceipt(runId, callId);
      const result = options.produce
        ? await options.produce(input.exitCode ?? 0, receipt)
        : markShellCallResult(
            buildExecForegroundResult({
              outcome: buildExecExitOutcome({
                exit: {
                  reason: "exit",
                  exitCode: input.exitCode ?? 0,
                  exitSignal: null,
                  durationMs: 1,
                  stdout: "synthetic output",
                  stderr: "",
                  timedOut: false,
                  noOutputTimedOut: false,
                },
                aggregated: "synthetic output\n".repeat(3_000),
                durationMs: 1,
                timeoutSec: undefined,
                processContinuationAvailable: false,
              }),
            }),
            receipt,
          );
      keys.push(shellCallResultKey(result, runId, callId)!);
      return options.raw?.(result, callId) ?? result;
    },
  };
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
  const native = createSubscribedToolSearchExecutor({
    attempt: { runId },
    runSignal: new AbortController().signal,
    sessionManager: manager,
    subscription,
    isCurrent: () => current,
    isReplaySafeTool: () => false,
    nestedToolActivityState: { scopeId: "shells", successfulToolNames: new Set() },
  });
  const runtime = new ToolSearchRuntime(
    { catalogRef, executeTool: options.wrap?.(native) ?? native },
    resolveToolSearchConfig(),
  );
  const registry = createEmptyPluginRegistry();
  const handler = async ({ result }: { result: AgentToolResult<unknown> }) => ({
    result:
      (await options.present?.(result)) ??
      Object.assign({}, result, {
        content: [{ type: "text", text: "compacted synthetic output" }],
        details: {
          ...readToolResultDetails(result),
          aggregated: "compacted synthetic output",
          tokenjuice: { compacted: true },
        },
      }),
  });
  registry.agentToolResultMiddlewares.push({
    pluginId: "synthetic-shell-presentation",
    source: "test",
    runtimes: ["openclaw"],
    handler,
    rawHandler: handler,
  });
  onTestFinished(() => {
    subscription.unsubscribe();
    clearToolSearchCatalog({ catalogRef });
  });
  return {
    manager,
    keys,
    supersede: () => {
      current = false;
    },
    call: (exitCode = 0) =>
      withPluginRuntimeRegistryScope(registry, () => runtime.call(toolName, { exitCode })),
    messages: () =>
      manager.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
  };
}

it.each([
  { exitCode: 0, status: "completed", failureKind: undefined, isError: false },
  { exitCode: 7, status: "completed", failureKind: undefined, isError: false },
  { exitCode: 126, status: "failed", failureKind: "shell-not-executable", isError: true },
  { exitCode: 127, status: "failed", failureKind: "shell-command-not-found", isError: true },
])(
  "commits the shell observation after nested presentation replaces exit $exitCode",
  async ({ exitCode, status, failureKind, isError }) => {
    const shell = createShellRuntime();
    const retained = await shell.call(exitCode);
    expect(retained.result).toMatchObject({
      content: [{ text: "compacted synthetic output" }],
      details: { status, exitCode, tokenjuice: { compacted: true } },
    });
    expect(readToolResultDetails(retained.result)?.failureKind).toBe(failureKind);
    expect(shell.messages()).toHaveLength(1);
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", shell.keys[0]);
    const nested = readNestedToolActivity(shell.messages()[0])!;
    expect(nested.details.isError).toBe(isError);
    expect(
      shellCallResultKey(retained.result, "shell-observation", nested.details.toolCallId),
    ).toBeUndefined();
    expect(nested.details.result).toMatchObject({
      content: [{ text: "compacted synthetic output" }],
    });
  },
);

it.each([
  { label: "node", toolName: "exec", produce: createNodeShellResult },
  { label: "poll", toolName: "process", produce: createPolledShellResult },
] as const)(
  "commits an observed nonzero $label exit after replacement",
  async ({ toolName, produce }) => {
    const shell = createShellRuntime({ toolName, produce });
    const retained = await shell.call(7);
    expect(retained.result).toMatchObject({
      content: [{ text: "compacted synthetic output" }],
      details: { status: "failed", exitCode: 7 },
    });
    expect(readToolResultDetails(retained.result)?.failureKind).toBeUndefined();
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", shell.keys[0]);
    const nested = readNestedToolActivity(shell.messages()[0])!;
    expect(nested.details.isError).toBe(true);
    expect(
      shellCallResultKey(retained.result, "shell-observation", nested.details.toolCallId),
    ).toBeUndefined();
  },
);

it("does not acknowledge a node failure whose presentation adds a failure kind", async () => {
  const shell = createShellRuntime({
    produce: createNodeShellResult,
    present: (result) => ({
      content: [],
      details: { ...readToolResultDetails(result), failureKind: "shell-command-not-found" },
    }),
  });
  await shell.call(127);
  expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
});

it("does not carry a no-dispatch receipt into an observed exit presentation", async () => {
  const shell = createShellRuntime({
    produce: createNodeShellResult,
    raw: (result) => {
      result.details = { ...readToolResultDetails(result), reason: "not-dispatched" };
      return result;
    },
    present: () => ({ content: [], details: { status: "failed", exitCode: 7 } }),
  });
  await shell.call(7);
  expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
});

it.each([
  ["changed exit", { status: "completed", exitCode: 2 }],
  ["absent exit", { status: "completed" }],
  ["absent status", { exitCode: 0 }],
  ["running", { status: "running", exitCode: 0 }],
  ["failed", { status: "failed", exitCode: 0 }],
  ["unknown", { status: "completed", exitCode: 0, reason: "outcome-unknown" }],
  ["signal", { status: "completed", exitCode: 0, exitSignal: "SIGTERM" }],
  ["timeout", { status: "completed", exitCode: 0, timedOut: true }],
  ["no-output timeout", { status: "completed", exitCode: 0, noOutputTimedOut: true }],
  ["failure reason", { status: "completed", exitCode: 0, exitReason: "manual-cancel" }],
  ["middleware error", { status: "completed", exitCode: 0, middlewareError: true }],
  ["unsuccessful", { status: "completed", exitCode: 0, success: false }],
] as const)(
  "does not acknowledge a shell observation with %s presentation",
  async (_name, details) => {
    const shell = createShellRuntime({ present: () => ({ content: [], details }) });
    await shell.call();
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
  },
);

it.each(["unmarked", "wrong run", "wrong call", "running", "uncertain"] as const)(
  "does not derive a shell observation from %s raw evidence",
  async (kind) => {
    const shell = createShellRuntime({
      raw: (result, callId) => {
        const copy = { ...result };
        if (kind === "unmarked") {
          return copy;
        }
        if (kind === "running" || kind === "uncertain") {
          copy.details =
            kind === "running"
              ? { status: "running", exitCode: 0 }
              : { status: "completed", exitCode: 0, reason: "outcome-unknown" };
        }
        return bindShellResultObservation(
          copy,
          shellCallReceipt(
            kind === "wrong run" ? "other" : "shell-observation",
            kind === "wrong call" ? "other" : callId,
          ),
        );
      },
      present: () => ({ content: [], details: { status: "completed", exitCode: 0 } }),
    });
    await shell.call();
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
  },
);

it("does not acknowledge omitted shell output or a rejected acceptance", async () => {
  const omitted = createShellRuntime({
    present: (result) => ({
      ...result,
      details: { ...readToolResultDetails(result), aggregated: "synthetic output".repeat(3_000) },
    }),
  });
  await omitted.call();
  expect(isNestedToolActivityResultOmitted(readNestedToolActivity(omitted.messages()[0])!)).toBe(
    true,
  );
  expect(omitted.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
  const rejected = createShellRuntime({
    wrap: (native) => (call) =>
      native({
        ...call,
        acceptResultBeforeProjection: async () => {
          throw new Error("synthetic acceptance rejected");
        },
      }),
  });
  await expect(rejected.call()).rejects.toThrow("synthetic acceptance rejected");
  expect(rejected.messages()[0]).toHaveProperty(
    "idempotencyKey",
    expect.stringMatching(/^shells:/),
  );
});

it.each([
  ["missing failure kind", { status: "failed", exitCode: 127 }],
  [
    "changed failure kind",
    { status: "failed", exitCode: 127, failureKind: "shell-not-executable" },
  ],
  ["changed status", { status: "completed", exitCode: 127 }],
  [
    "success override",
    { status: "failed", exitCode: 127, failureKind: "shell-command-not-found", success: true },
  ],
  [
    "new error",
    {
      status: "failed",
      exitCode: 127,
      failureKind: "shell-command-not-found",
      error: "synthetic middleware error",
    },
  ],
  [
    "memory limit",
    { status: "failed", exitCode: 127, failureKind: "memory-limit", exitReason: "memory-limit" },
  ],
] as const)(
  "does not acknowledge a verified failed exit with %s presentation",
  async (_name, details) => {
    const shell = createShellRuntime({ present: () => ({ content: [], details }) });
    await shell.call(127);
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
  },
);

it.each([
  { kind: "error", exitCode: 0 },
  { kind: "success", exitCode: 127 },
  { kind: "refused", exitCode: 0 },
])("does not acknowledge exit $exitCode presented as $kind", async ({ kind, exitCode }) => {
  const shell = createShellRuntime({
    present: (result) => {
      const presented = {
        ...result,
        content: [],
        details: { ...readToolResultDetails(result), aggregated: "synthetic summary" },
      };
      return kind === "refused"
        ? markToolExecutionRefused(presented, { kind: "gated", reason: "synthetic refusal" })
        : { ...presented, isError: kind === "error" };
    },
  });
  await shell.call(exitCode);
  expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
});

it("keeps concurrent node observations bound to their own accepted result", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const shell = createShellRuntime({
    produce: createNodeShellResult,
    present: async (result) => {
      if (readToolResultDetails(result)?.exitCode === 0) {
        entered.resolve();
        await release.promise;
      }
      return {
        content: [],
        details: { ...readToolResultDetails(result), aggregated: "synthetic summary" },
      };
    },
  });
  const first = shell.call();
  try {
    await entered.promise;
    await shell.call(7);
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", shell.keys[1]);
    expect(readNestedToolActivity(shell.messages()[0])?.details.isError).toBe(true);
  } finally {
    release.resolve();
    await first;
  }
  expect(shell.messages()[1]).toHaveProperty("idempotencyKey", shell.keys[0]);
});

it.each([0, 126])(
  "captures exit %s before middleware mutates the raw outcome",
  async (exitCode) => {
    const shell = createShellRuntime({
      present: (result) => {
        const details = readToolResultDetails(result)!;
        details.exitCode = exitCode === 0 ? 7 : 127;
        if (exitCode === 126) {
          details.failureKind = "shell-command-not-found";
        }
        return { content: [], details: { ...details, aggregated: "synthetic summary" } };
      },
    });
    await shell.call(exitCode);
    expect(shell.messages()[0]).toHaveProperty("idempotencyKey", expect.stringMatching(/^shells:/));
  },
);

it("preserves an already trusted failed shell observation", async () => {
  const shell = createShellRuntime({
    raw: (result) => {
      result.content = [{ type: "text", text: "synthetic failure" }];
      result.details = { status: "failed", exitCode: 7 };
      return result;
    },
    present: (result) => result,
  });
  await shell.call(7);
  expect(shell.messages()[0]).toHaveProperty("idempotencyKey", shell.keys[0]);
  expect(readNestedToolActivity(shell.messages()[0])?.details.isError).toBe(true);
});

it.each([
  { outcome: "superseded", exitCode: 0 },
  { outcome: "persistence rejected", exitCode: 0 },
  { outcome: "superseded", exitCode: 127 },
  { outcome: "persistence rejected", exitCode: 127 },
])("does not commit exit $exitCode when $outcome", async ({ outcome, exitCode }) => {
  const shell = createShellRuntime({
    present: (result) => {
      if (outcome === "superseded") {
        shell.supersede();
      }
      return {
        content: [],
        details: { ...readToolResultDetails(result), aggregated: "synthetic summary" },
      };
    },
  });
  if (outcome === "persistence rejected") {
    vi.spyOn(shell.manager, "appendMessageAsync").mockRejectedValue(
      new Error("synthetic persistence failure"),
    );
  }
  await shell.call(exitCode);
  expect(shell.messages()).toEqual([]);
});

it("binds the dispatcher receipt to the completed core read and the original call", async () => {
  const result = { content: [], details: {} };
  const ctx = createReadContext([
    { ...createStubTool("read"), execute: async () => result },
    { ...createStubTool("write"), execute: async () => result },
    { ...createStubTool("browser"), execute: async () => result },
    {
      ...createStubTool("automations"),
      parameters: Type.Object({ action: Type.String() }),
      execute: async () => result,
    },
  ]);
  const dispatch = createToolSearchTools(ctx).find((tool) => tool.name === "dispatch_action")!;
  const requests = [
    ["read", {}, true],
    ["write", {}, false],
    ["browser", {}, false],
    ["automations", { action: "list" }, true],
    ["automations", { action: "update" }, false],
  ] as const;
  await Promise.all(
    requests.map(async ([id, args, expected]) => {
      const input = { id, args };
      const call = {
        runId: ctx.runId,
        toolName: dispatch.name,
        toolCallId: "dispatch-" + id + JSON.stringify(args),
        arguments: input,
      };
      const output = await dispatch.execute(call.toolCallId, input);
      expect(consumeToolReadReceipt(output, { ...call, toolCallId: "other" })).toBe(false);
      expect(consumeToolReadReceipt(output, { ...call, runId: "different" })).toBe(false);
      expect(consumeToolReadReceipt(output, { ...call, arguments: {} })).toBe(false);
      expect(consumeToolReadReceipt(output, call), call.toolCallId).toBe(expected);
      expect(consumeToolReadReceipt(output, call)).toBe(false);
    }),
  );
});

it.each([
  "custom",
  "copy-call",
  "copy-result",
  "started",
  "failed",
  "cancelled",
  "plugin",
] as const)("withholds a dispatch receipt for a %s read", async (route) => {
  const controller = new AbortController();
  const read = {
    ...createStubTool("read"),
    execute: async () => ({
      content: [],
      details:
        route === "started"
          ? { async: true, status: "started" }
          : route === "failed"
            ? { status: "error" }
            : {},
    }),
  };
  if (route === "plugin") {
    setPluginToolMeta(read, { pluginId: "other", optional: false, replaySafe: true });
  }
  const ctx = createReadContext([read], (native) => async (call) => {
    if (route === "custom") {
      return call.acceptResultBeforeProjection({
        content: [],
        details: { state: "read_completed" },
      });
    }
    const accepted = await native(route === "copy-call" ? { ...call } : call);
    if (route === "cancelled") {
      controller.abort();
    }
    return route === "copy-result" ? { ...accepted } : accepted;
  });
  const dispatch = createToolSearchTools(ctx).find((tool) => tool.name === "dispatch_action")!;
  const input = { id: "read", args: {} };
  const output = await dispatch.execute(route, input, controller.signal);
  expect(
    consumeToolReadReceipt(output, {
      runId: ctx.runId,
      toolName: dispatch.name,
      toolCallId: route,
      arguments: input,
    }),
  ).toBe(false);
});

it("checks the executed action when a list request is adjusted", async () => {
  const execute = vi.fn(async (_id: string, _args: unknown) => ({ content: [], details: {} }));
  const ctx = createReadContext([
    {
      ...createStubTool("automations"),
      parameters: Type.Object({ action: Type.String() }),
      prepareArguments: () => ({ action: "update" }),
      execute,
    },
  ]);
  const dispatch = createToolSearchTools(ctx).find((tool) => tool.name === "dispatch_action")!;
  const input = { id: "automations", args: { action: "list" } };
  const output = await dispatch.execute("adjusted", input);
  expect(execute.mock.calls[0]?.[1]).toEqual({ action: "update" });
  expect(
    consumeToolReadReceipt(output, {
      runId: ctx.runId,
      toolName: dispatch.name,
      toolCallId: "adjusted",
      arguments: input,
    }),
  ).toBe(false);
});
