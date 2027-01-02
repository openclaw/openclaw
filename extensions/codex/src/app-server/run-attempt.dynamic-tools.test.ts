import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { runWithAgentHarnessUserInputContinuation } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import { onAgentEvent, type AgentEventPayload } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createProcessPollDeliveryContract,
  createRequiredExecRuntimeContract,
  createPluginReloadTurnFixture,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import {
  hasPendingInternalDiagnosticEvent,
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { createDynamicToolCall, textToolResult } from "./dynamic-tools.test-support.js";
import { CodexAppServerEventProjector } from "./event-projector.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import * as waitInput from "./native-wait-input.js";
import {
  flattenCodexDynamicToolFunctions,
  CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
  type CodexDynamicToolCallParams,
  type CodexThreadStartParams,
} from "./protocol.js";
import { turnCompleted } from "./protocol.test-helpers.js";
import { answerCompleted } from "./run-attempt-continuity.test-support.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createTestParams,
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  multiplexCodexTestClientHandlers,
  createResumeHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import { CodexServerRequests } from "./server-requests.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

function callTool(
  harness: ReturnType<typeof createStartedThreadHarness>,
  tool: string,
  callId: string,
  args: CodexDynamicToolCallParams["arguments"] = {},
  requestId = callId,
) {
  return harness.handleServerRequest({
    id: requestId,
    method: "item/tool/call",
    params: createDynamicToolCall(tool, args, callId),
  });
}

async function startTool(
  tool: ReturnType<typeof createRuntimeDynamicTool> | ReturnType<typeof createRuntimeDynamicTool>[],
  {
    harness = createStartedThreadHarness(),
    clock = false,
    ...overrides
  }: Partial<ReturnType<typeof createTestParams>> & {
    harness?: ReturnType<typeof createStartedThreadHarness>;
    clock?: boolean;
  } = {},
) {
  const params = Object.assign(
    createTestParams(),
    { runtimePlan: createCodexRuntimePlanFixture() },
    overrides,
  );
  setCodexTestToolFactory(params, () => (Array.isArray(tool) ? tool : [tool]));
  setCodexTestModelSupportsTools(params, true);
  onTestFinished(await bindProductionHarnessHostCapabilitiesForTest(params));
  if (clock) {
    fakeClock();
  }
  return { harness, run: runCodexAppServerAttempt(params) };
}

async function completeRun(
  harness: ReturnType<typeof createStartedThreadHarness>,
  run: ReturnType<typeof runCodexAppServerAttempt>,
) {
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  expect(readAttemptTerminal(await run)).toMatchObject({ aborted: false, timedOut: false });
}

function expectToolResult(result: unknown, text: string) {
  expect(result).toMatchObject(toolResponse(expect.stringContaining(text)));
}

function toolResponse(text: string, success = true) {
  return { success, contentItems: [{ type: "inputText", text }] };
}

function pendingTool(name: string, text: string, details: Record<string, string> = {}) {
  const started = createDeferred<void>(),
    finish = createDeferred<void>();
  let signal: AbortSignal | undefined;
  const tool = createRuntimeDynamicTool(name);
  tool.execute = vi.fn(async (_id, _args, value) => {
    signal = value;
    started.resolve();
    await finish.promise;
    return textToolResult(text, details);
  });
  return { tool, started: started.promise, finish: finish.resolve, signal: () => signal };
}

function fakeClock() {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
}

function observeDiagnostics() {
  const events: DiagnosticEventPayload[] = [];
  onTestFinished(onInternalDiagnosticEvent((event) => events.push(event)));
  return events;
}

setupRunAttemptTestHooks();

describe("runCodexAppServerAttempt dynamic tools", () => {
  it.each([
    { late: false, status: "answered" },
    { late: true, status: "answered" },
    { late: "checkpoint", status: "answered" },
    { late: "receipt", status: "answered" },
    { late: true, status: "ready_to_verify" },
    { late: true, status: "action_unresolved" },
  ])(
    "retains only accepted late user input for continuation ($late, $status)",
    async ({ late, status }) => {
      const pending = pendingTool("ask_user", "Color: Blue", { status });
      const params = createTestParams();
      await attachSqliteSessionTarget(
        params,
        path.join(tempDir, "question.sqlite"),
        params.sessionId,
      );
      const checkpoint = createDeferred<void>();
      const releaseCheckpoint = createDeferred<void>();
      onTestFinished(() => {
        pending.finish();
        releaseCheckpoint.resolve();
      });
      if (late === "checkpoint") {
        const recorded = vi.spyOn(
          CodexAppServerEventProjector.prototype,
          "recordDynamicToolResult",
        );
        recorded.mockImplementationOnce(function (this: CodexAppServerEventProjector, result) {
          recorded.mockRestore();
          this.recordDynamicToolResult(result);
          const flush = this.transcriptCheckpoint.flush.bind(this.transcriptCheckpoint);
          vi.spyOn(this.transcriptCheckpoint, "flush").mockImplementationOnce(async (...args) => {
            checkpoint.resolve();
            await releaseCheckpoint.promise;
            await flush(...args);
          });
        });
      }
      const continuation: { input?: readonly string[] } = {};
      const { harness, run } = await runWithAgentHarnessUserInputContinuation(
        (input) => {
          continuation.input = input;
        },
        () => startTool(pending.tool, params),
      );
      await run.waitForTurnAccepted();
      const response = callTool(harness, "ask_user", "question-answer");
      await pending.started;
      if (late === true) {
        await harness.notify(answerCompleted("Which color should I use?"));
      }
      pending.finish();
      if (late === "checkpoint") {
        await checkpoint.promise;
        await harness.notify(answerCompleted("Which color should I use?"));
        releaseCheckpoint.resolve();
      }
      expectToolResult(await response, "Color: Blue");
      if (late === "receipt") {
        await harness.notify(answerCompleted("Which color should I use?"));
      }
      if (!late) {
        await harness.notify({
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              type: "dynamicToolCall",
              id: "question-answer",
              tool: "ask_user",
              arguments: {},
              status: "completed",
              ...toolResponse("Color: Blue"),
            },
          },
        });
        await harness.notify(answerCompleted("I will use Blue."));
      }
      const result = await run;
      expect(result).not.toHaveProperty("unconsumedUserInput");
      if (late && status !== "action_unresolved") {
        expect(continuation.input?.map((input) => JSON.parse(input))).toEqual([
          { tool: "ask_user", arguments: {}, result: toolResponse("Color: Blue") },
        ]);
      } else {
        expect(continuation.input).toBeUndefined();
      }
      const continues = late !== false && status !== "action_unresolved";
      expect(Boolean(result.assistantTranscriptOwned)).toBe(!continues);
      const messages = await readTranscriptMessagesByIdentity(params);
      expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
      if (continues) {
        expect(messages).not.toContainEqual(
          expect.objectContaining({ __openclaw: expect.objectContaining({ runTerminal: true }) }),
        );
      }
      expect(pending.tool.execute).toHaveBeenCalledOnce();
      expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, timedOut: false });
    },
  );

  it("keeps a pending tool result when Codex completes silently before the tool", async () => {
    const pending = pendingTool("lookup", "found");
    const { harness, run } = await startTool(pending.tool);
    await run.waitForTurnAccepted();
    const request = callTool(harness, "lookup", "lookup-1");
    await pending.started;
    await harness.notify(answerCompleted("NO_REPLY"));
    await setImmediate();
    pending.finish();
    await request;
    const result = await run;
    expect(readAttemptTerminal(result).promptError).toBeNull();
    expect(result.messagesSnapshot).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "lookup-1", isError: false }),
    );
  });

  it("enforces Gateway policy on an owner turn's tool declarations and callbacks", async () => {
    const task = createRuntimeDynamicTool("managed_task");
    task.parameters = {
      type: "object",
      properties: { action: { type: "string", enum: ["read", "write"] } },
      required: ["action"],
    };
    const admin = createRuntimeDynamicTool("gateway");
    const config = createTestParams().config;
    const managedConfig = {
      ...config,
      tools: {
        ...config?.tools,
        gatewayPolicy: { allow: ["managed_task"], actions: { managed_task: ["read"] } },
      },
    };
    setRuntimeConfigSnapshot(managedConfig);
    const { harness, run } = await startTool([task, admin], {
      senderIsOwner: true,
      config: managedConfig,
      clock: true,
    });
    try {
      await run.waitForTurnAccepted();
      const start = harness.requests.find(({ method }) => method === "thread/start")
        ?.params as CodexThreadStartParams;
      expect(flattenCodexDynamicToolFunctions(start.dynamicTools ?? [])).toMatchObject([
        { name: "managed_task", inputSchema: { properties: { action: { enum: ["read"] } } } },
      ]);
      await expect(callTool(harness, "gateway", "denied-admin")).resolves.toMatchObject({
        success: false,
      });
      for (const [callId, args] of [
        ["denied-action", { action: "write" }],
        ["missing-action", {}],
      ] as const) {
        await expect(callTool(harness, "managed_task", callId, args)).resolves.toMatchObject(
          toolResponse(expect.stringContaining("Gateway tool policy"), false),
        );
      }
      expect(admin.execute).not.toHaveBeenCalled();
      expect(task.execute).not.toHaveBeenCalled();
      await expect(
        callTool(harness, "managed_task", "allowed-task", { action: "read" }),
      ).resolves.toMatchObject({ success: true });
      expect(task.execute).toHaveBeenCalledOnce();
      await completeRun(harness, run);
    } finally {
      harness.close();
      await run;
      vi.useRealTimers();
    }
  });

  it.each<
    [
      string,
      number,
      CodexDynamicToolCallParams["arguments"],
      number,
      "complete" | "timeout" | "stop",
    ]
  >([
    ["default review", 1_800_000, {}, 0, "complete"],
    ["original parent deadline", 1_200_000, {}, 500_000, "timeout"],
    ["Stop with unlimited parent", MAX_TIMER_TIMEOUT_MS, {}, 0, "stop"],
  ])("keeps AutoReview and its replay within %s", async (_scenario, parentMs, args, ageMs, end) => {
    const pending = pendingTool("autoreview", "Complete canonical review report");
    const upstream = new AbortController();
    const { tool } = pending;
    tool.parameters = {
      type: "object",
      properties: { timeoutSeconds: { type: "number" }, passes: { type: "integer" } },
    };
    const harness = createStartedThreadHarness(
      async (method) => {
        if (method === "turn/interrupt") {
          queueMicrotask(
            () => void harness.notify(turnCompleted({ id: "turn-1", status: "interrupted" })),
          );
        }
      },
      { persistedThreads: [] },
    );
    const { run } = await startTool(tool, {
      timeoutMs: parentMs,
      abortSignal: upstream.signal,
      harness,
      clock: true,
    });
    try {
      await run.waitForTurnAccepted();
      await vi.advanceTimersByTimeAsync(ageMs);
      let settled = 0;
      const original = callTool(harness, "autoreview", "review", args);
      void original.then(() => settled++);
      await pending.started;
      const replay = callTool(harness, "autoreview", "review", args, "review-replay");
      void replay.then(() => settled++);
      await vi.advanceTimersByTimeAsync(690_000);
      expect(settled).toBe(0);
      expect(pending.signal()?.aborted).toBe(false);
      expect(tool.execute).toHaveBeenCalledOnce();
      if (end === "timeout") {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(pending.signal()?.aborted).toBe(true);
      } else if (end !== "complete") {
        upstream.abort(new Error("Stopped by user"));
        expect(pending.signal()?.aborted).toBe(true);
      }
      pending.finish();
      const [result, repeated] = await Promise.all([original, replay]);
      expect(repeated).toEqual(result);
      expect(result).toMatchObject({ success: end === "complete" });
      if (end === "complete") {
        expect(result).toMatchObject(toolResponse("Complete canonical review report"));
        await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      }
      expect(readAttemptTerminal(await run)).toMatchObject({
        timedOut: end === "timeout",
        aborted: end !== "complete",
      });
    } finally {
      pending.finish();
      harness.close();
      await run;
      vi.useRealTimers();
    }
  });

  it("prepares hosted search policy for a recovered dashboard turn", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", `${tempDir}/state`);
    const sessionKey = "agent:main:dashboard:recovered";
    const harness = createStartedThreadHarness();
    const params = Object.assign(createTestParams(), {
      sessionKey,
      sandboxSessionKey: sessionKey,
      config: {},
      inputProvenance: {
        kind: "internal_system" as const,
        sourceSessionKey: sessionKey,
        sourceTool: "main_session_restart_recovery",
      },
    });
    setCodexTestModelSupportsTools(params, true);
    setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("message")]);
    setRuntimeConfigSnapshot(params.config);
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await completeRun(harness, run);
  });

  it("delivers one long-running command result to the original request and its replay", async () => {
    const pending = pendingTool("sandbox_exec", "command finished");
    let timeoutMs = 1_800_000;
    const tool = {
      ...pending.tool,
      getExecutionTimeoutMs: () => timeoutMs,
      parameters: {
        type: "object",
        properties: { command: { type: "string" }, awaitResults: { type: "boolean" } },
      },
    };
    const harness = createStartedThreadHarness();
    const respond = vi.fn();
    const requests = new CodexServerRequests(respond);
    multiplexCodexTestClientHandlers(harness.client);
    harness.client.addRequestHandler = (handler) => {
      requests.handlers.add(handler);
      return () => requests.handlers.delete(handler);
    };
    const { run } = await startTool(tool, { harness, clock: true, timeoutMs: 900_000 });
    try {
      await run.waitForTurnAccepted();
      const params = createDynamicToolCall("sandbox_exec", {
        command: "build",
        awaitResults: true,
      });
      const request = (id: string) => requests.handle({ id, method: "item/tool/call", params });
      const original = request("original");
      await pending.started;
      await vi.advanceTimersByTimeAsync(10_000);
      timeoutMs = 5_000;
      const replay = request("replay");
      await vi.advanceTimersByTimeAsync(690_000);
      pending.finish();
      await Promise.all([original, replay]);
      await completeRun(harness, run);
      for (const id of ["original", "replay"]) {
        expect(respond).toHaveBeenCalledWith({ id, result: toolResponse("command finished") });
      }
      expect(tool.execute).toHaveBeenCalledOnce();
    } finally {
      pending.finish();
      harness.close();
      vi.useRealTimers();
    }
  });

  it("extends both original and replay deadlines for a hook-rewritten foreground exec", async () => {
    const command = createRequiredExecRuntimeContract();
    const hookEntered = createDeferred<void>();
    const finishHook = createDeferred<void>();
    const rewriteHook = vi.fn(async () => {
      hookEntered.resolve();
      await finishHook.promise;
      return { params: { awaitResults: true } };
    });
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_tool_call", timeoutMs: 120_000, handler: rewriteHook },
      ]),
    );
    const harness = createStartedThreadHarness();
    const respond = vi.fn();
    const requests = new CodexServerRequests(respond);
    multiplexCodexTestClientHandlers(harness.client);
    harness.client.addRequestHandler = (handler) => {
      requests.handlers.add(handler);
      return () => requests.handlers.delete(handler);
    };
    const { run } = await startTool(
      { ...command.tool, name: "sandbox_exec" },
      { harness, clock: true, timeoutMs: 400_000 },
    );
    try {
      await run.waitForTurnAccepted();
      const params = createDynamicToolCall("sandbox_exec", {
        command: "verify-hook-required",
        yieldMs: 10,
      });
      const request = (id: string) => requests.handle({ id, method: "item/tool/call", params });
      const original = request("original");
      await hookEntered.promise;
      await vi.advanceTimersByTimeAsync(50_000);
      const replay = request("replay");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(command.spawn).not.toHaveBeenCalled();
      finishHook.resolve();
      await command.started;
      await vi.advanceTimersByTimeAsync(110_000);
      expect(respond).not.toHaveBeenCalled();
      command.finish();
      await Promise.all([original, replay]);
      await completeRun(harness, run);
      expect(rewriteHook).toHaveBeenCalledTimes(1);
      expect(command.spawn).toHaveBeenCalledTimes(1);
      for (const id of ["original", "replay"]) {
        expect(respond).toHaveBeenCalledWith({
          id,
          result: {
            success: true,
            contentItems: [
              { type: "inputText", text: expect.stringContaining("REQUIRED_NATIVE_RESULT") },
            ],
          },
        });
      }
    } finally {
      finishHook.resolve();
      command.close();
      harness.close();
      vi.useRealTimers();
    }
  });

  it("retains a required command as one native pending call until terminal collection", async () => {
    const command = createRequiredExecRuntimeContract();
    const { harness, run } = await startTool(
      { ...command.tool, name: "sandbox_exec" },
      { clock: true, timeoutMs: 120_000 },
    );
    let response: ReturnType<typeof callTool> | undefined;
    try {
      await harness.waitForMethod("turn/start");
      let collected = false;
      response = callTool(harness, "sandbox_exec", "required-command", {
        command: "verify-required",
        awaitResults: true,
        yieldMs: 10,
      }).then((value) => {
        collected = true;
        return value;
      });
      await command.started;
      await vi.advanceTimersByTimeAsync(91_000);
      expect(collected).toBe(false);
      expect(command.spawn).toHaveBeenCalledOnce();
      expect(harness.requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
      command.finish();
      expectToolResult(await response, "REQUIRED_NATIVE_RESULT");
      await completeRun(harness, run);
    } finally {
      vi.useRealTimers();
      command.finish();
      await response;
      command.close();
    }
  });

  it("acknowledges a terminal sandbox process poll only after Codex accepts its exact result", async () => {
    const process = createProcessPollDeliveryContract("codex-result-delivery");
    const turnStarted = createDeferred<void>();
    const harness = createStartedThreadHarness(async (method) => {
      if (method === "turn/start") {
        turnStarted.resolve();
      }
    });
    const { run } = await startTool(
      {
        ...process.tool,
        name: "sandbox_process",
      },
      { harness, clock: true },
    );
    try {
      await Promise.race([
        turnStarted.promise,
        run.then((result) => {
          throw new Error("Attempt ended before turn/start", { cause: result });
        }),
      ]);
      const response = await callTool(
        harness,
        "sandbox_process",
        "process-poll",
        process.pollArguments,
      );
      expectToolResult(response, "completed output");
      expect(process.pendingNotifications()).toEqual(["unrelated event", "exec completed"]);
      const completed = (turnId: string, result: unknown) => ({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId,
          item: {
            type: "dynamicToolCall",
            id: "process-poll",
            tool: "sandbox_process",
            ...(result as object),
          },
        },
      });
      await harness.notify(completed("old-turn", response));
      await harness.notify(
        completed("turn-1", toolResponse("Could not decode tool response", false)),
      );
      expect(process.pendingNotifications()).toEqual(["unrelated event", "exec completed"]);
      await harness.notify(completed("turn-1", response));
      expect(process.pendingNotifications()).toEqual(["unrelated event"]);
    } finally {
      try {
        await completeRun(harness, run);
      } finally {
        vi.useRealTimers();
        process.close();
      }
    }
  });

  it("returns a credential result after the maximum human wait without harness cancellation", async () => {
    const waitMs = 3_600_000;
    const pending = pendingTool("secrets", "Credential request expired; no_answer.", {
      status: "no_answer",
    });
    const { tool } = pending;
    tool.parameters = {
      type: "object",
      properties: {
        action: { type: "string" },
        name: { type: "string" },
        timeoutSeconds: { type: "integer" },
      },
    };
    const { harness, run } = await startTool(tool, {
      timeoutMs: waitMs + 120_000,
    });
    try {
      await harness.waitForMethod("turn/start");
      vi.useFakeTimers();
      let settled = false;
      const response = callTool(harness, "secrets", "credential-wait", {
        action: "request",
        name: "TEST_API_KEY",
        timeoutSeconds: 3600,
      }).then((result) => {
        settled = true;
        return result;
      });
      await pending.started;
      await vi.advanceTimersByTimeAsync(waitMs);
      expect(settled).toBe(false);
      expect(pending.signal()?.aborted).toBe(false);
      pending.finish();
      expectToolResult(await response, "no_answer");
      await completeRun(harness, run);
    } finally {
      pending.finish();
      vi.useRealTimers();
    }
  });

  it("emits one eager audit lifecycle when runtime normalization clones a wrapped tool", async () => {
    const events = observeDiagnostics();
    const isStart = (event: DiagnosticEventPayload) =>
      event.type === "tool.execution.started" && event.toolCallId === "call-echo-audit";
    let hasStarted = false;
    const tool = createRuntimeDynamicTool("echo");
    const execute = vi.fn(async () => {
      hasStarted = events.some(isStart) || hasPendingInternalDiagnosticEvent(isStart);
      return textToolResult("echo done");
    });
    tool.execute = execute;

    const runtimePlan = createCodexRuntimePlanFixture();
    const { harness, run } = await startTool(tool, {
      runtimePlan: {
        ...runtimePlan,
        tools: {
          ...runtimePlan.tools,
          normalize: (tools) => tools.map((entry) => ({ ...entry })),
        },
      },
    });
    await harness.waitForMethod("turn/start");
    expect(await callTool(harness, "echo", "call-echo-audit")).toMatchObject({ success: true });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    await waitForDiagnosticEventsDrained();

    expect(execute).toHaveBeenCalledOnce();
    expect(hasStarted).toBe(true);
    expect(
      events
        .filter((event) => "toolCallId" in event && event.toolCallId === "call-echo-audit")
        .map((event) => event.type),
    ).toEqual(["tool.execution.started", "tool.execution.completed"]);
  });

  it.each(["text", "tool", "read", "collector"])(
    "settles or hands over native %s during a pending reload after unused lease yield",
    async (kind) => {
      await using reload = createPluginReloadTurnFixture();
      const tool = createRuntimeDynamicTool(kind === "collector" ? "structured_output" : "report");
      tool.execute = vi.fn(async () => ({
        ...textToolResult("finished"),
        terminate: kind !== "read",
      }));
      const { harness, run } = await startTool(tool, reload.callbacks);
      await run.waitForTurnAccepted();
      expect(await reload.reserve()).toEqual({ pending: true, retained: 0, calls: 1 });
      if (kind !== "text") {
        await harness.notify({
          method: "rawResponseItem/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              type: "function_call",
              call_id: "final",
              name: tool.name,
              arguments: "{}",
              namespace: CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
            },
          },
        });
        await expect(callTool(harness, tool.name, "final")).resolves.toMatchObject({
          success: true,
        });
        await harness.notify({
          method: "rawResponse/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            responseId: "response-final",
          },
        });
        await setImmediate();
      } else {
        await harness.notify(answerCompleted("finished"));
      }
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, timedOut: false });
      expect(result.pluginRuntimeRefreshMessages !== undefined).toBe(kind === "read");
      expect(reload.continuesAfterAttempt()).toBe(kind === "read");
      expect(harness.requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
      if (kind !== "text") {
        expect(tool.execute).toHaveBeenCalledOnce();
        expect(
          result.messagesSnapshot.filter(
            (message) => message.role === "toolResult" && message.toolCallId === "final",
          ),
        ).toHaveLength(1);
      } else {
        expect(result.assistantTexts).toContain("finished");
      }
    },
  );

  it("checks a resumed wait against the call that returned a terminal tool result", async () => {
    const tool = createRuntimeDynamicTool("report");
    tool.execute = vi
      .fn()
      .mockResolvedValueOnce(textToolResult("progress"))
      .mockResolvedValueOnce({ ...textToolResult("finished"), terminate: true });
    const params = createTestParams();
    params.runtimePlan = createCodexRuntimePlanFixture();
    setCodexTestToolFactory(params, () => [tool]);
    setCodexTestModelSupportsTools(params, true);
    onTestFinished(await bindProductionHarnessHostCapabilitiesForTest(params));
    const warm = createStartedThreadHarness(undefined, { persistedThreads: [] });
    const first = runCodexAppServerAttempt(params);
    await first.waitForTurnAccepted();
    await completeRun(warm, first);
    warm.close();

    const read = vi
      .fn<NonNullable<Awaited<ReturnType<typeof waitInput.openNativeWaitInputWindow>>>>()
      .mockResolvedValue(["wait-1"]);
    using open = vi.spyOn(waitInput, "openNativeWaitInputWindow").mockResolvedValue(read);
    const harness = createResumeHarness("thread-1", async (method) => {
      if (method === "thread/resume") {
        const result = threadStartResult("thread-1");
        return {
          ...result,
          thread: { ...result.thread, path: "/workspace/codex/sessions/rollout-thread-1.jsonl" },
        };
      }
      return undefined;
    });
    const run = runCodexAppServerAttempt(params);
    try {
      await run.waitForTurnAccepted();
      expect(open).toHaveBeenCalledOnce();
      await harness.notify({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "collabAgentToolCall",
            tool: "wait",
            id: "wait-1",
            status: "completed",
            senderThreadId: "thread-1",
            receiverThreadIds: ["worker"],
            agentsStates: { worker: { status: "completed", message: "reading" } },
          },
        },
      });
      await expect(callTool(harness, "report", "progress")).resolves.toMatchObject({
        success: true,
      });
      expect(read).not.toHaveBeenCalled();
      await expect(callTool(harness, "report", "final")).resolves.toMatchObject({ success: true });
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "final",
          tool: "report",
        }),
        new Set(["wait-1"]),
      );
    } finally {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      harness.close();
      await run;
    }
  });

  it("emits normalized tool progress around app-server dynamic tool requests", async () => {
    const harness = createStartedThreadHarness();
    const onEvent = vi.fn<NonNullable<ReturnType<typeof createTestParams>["onAgentEvent"]>>();
    const onPhase = vi.fn();
    const globals: AgentEventPayload[] = [];
    const diagnostics = observeDiagnostics();
    onAgentEvent((event) => globals.push(event));
    const identity = { name: "lookup", toolCallId: "call-1", commandBearing: true };
    const errorText = "Unknown OpenClaw tool: lookup";
    const params = createTestParams();
    params.onAgentEvent = onEvent;
    params.onExecutionPhase = onPhase;

    const run = runCodexAppServerAttempt(params);
    await harness.waitForMethod("thread/start");
    await vi.waitFor(() =>
      expect(onPhase).toHaveBeenCalledWith(expect.objectContaining({ phase: "turn_accepted" })),
    );

    expect(
      await callTool(harness, "lookup", "call-1", {
        action: "search",
        command: "cat /private/operator-file",
        token: "plain-secret-value-12345",
        text: "hello",
      }),
    ).toMatchObject(toolResponse(errorText, false));

    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    await waitForDiagnosticEventsDrained();

    const events = onEvent.mock.calls.map(([event]) => event);
    const toolEvent = (phase: string) =>
      events.find((event) => event.stream === "tool" && event.data.phase === phase);
    expect(toolEvent("start")?.data).toMatchObject({
      ...identity,
      args: { action: "search", token: "plain-secret-value-12345", text: "hello" },
    });
    const resultEvent = events.find(
      (event) =>
        event.stream === "tool" && event.data.phase === "result" && event.data.result !== undefined,
    );
    expect(resultEvent?.data).toMatchObject({
      ...identity,
      isError: true,
      result: { content: [{ type: "text", text: errorText }] },
    });
    expect(resultEvent?.data.result).not.toHaveProperty("success");
    expect(resultEvent?.data.result).not.toHaveProperty("contentItems");
    expect(JSON.stringify(events)).toContain("plain-secret-value-12345");
    expect(
      globals.find((event) => event.stream === "tool" && event.data.phase === "start"),
    ).toMatchObject({
      runId: "run-1",
      sessionKey: "agent:main:session-1",
      data: { name: "lookup" },
    });
    const model = { provider: "codex", model: "gpt-5.4-codex", backend: "codex-app-server" };
    expect(onPhase).toHaveBeenCalledWith({ phase: "turn_accepted", ...model });
    expect(onPhase).toHaveBeenCalledWith({
      phase: "tool_execution_started",
      ...model,
      tool: "lookup",
      toolCallId: "call-1",
    });
    expect(diagnostics.filter((event) => event.type.startsWith("tool.execution."))).toMatchObject([
      { type: "tool.execution.started", runId: "run-1", toolName: "lookup", toolCallId: "call-1" },
      { type: "tool.execution.error", runId: "run-1", toolName: "lookup", toolCallId: "call-1" },
    ]);
  });

  it("passes normalized channel context to app-server dynamic tool result hooks", async () => {
    const afterToolCall = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "after_tool_call", handler: afterToolCall }]),
    );

    const { harness, run } = await startTool(createRuntimeDynamicTool("echo"), {
      messageChannel: "telegram",
      messageProvider: "telegram",
      currentChannelId: "telegram:-100123",
      sandboxSessionKey: "agent:main:policy",
    });
    await harness.waitForMethod("turn/start");
    await expect(callTool(harness, "echo", "call-echo-1")).resolves.toMatchObject({
      success: true,
    });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    expect(readAttemptTerminal(await run).promptError).toBeNull();

    await vi.waitFor(() => {
      expect(afterToolCall).toHaveBeenCalledTimes(1);
    });
    expect(afterToolCall.mock.calls[0]?.[1]).toMatchObject({
      agentId: "main",
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      runId: "run-1",
      channelId: "-100123",
      toolName: "echo",
      toolCallId: "call-echo-1",
    });
  });

  it.each([
    { verboseLevel: "on" as const, forced: false, outcome: "success" },
    { verboseLevel: "full" as const, forced: false, outcome: "success" },
    { verboseLevel: "off" as const, forced: true, outcome: "success" },
    { verboseLevel: "full" as const, forced: false, outcome: "error" },
    { verboseLevel: "full" as const, forced: false, outcome: "timeout" },
  ])(
    "keeps hidden $outcome progress private at $verboseLevel (forced=$forced)",
    async ({ verboseLevel, forced, outcome }) => {
      const pending = pendingTool("hidden_plugin_tool", "hidden output");
      const hiddenTool = { ...pending.tool, hideFromChannelProgress: true };
      if (outcome !== "timeout") {
        hiddenTool.execute = vi.fn(async () => {
          if (outcome === "error") {
            throw new Error("hidden failure");
          }
          return { content: [{ type: "text" as const, text: "hidden output" }], details: {} };
        });
      }
      const visibleTool = {
        ...createRuntimeDynamicTool("visible_plugin_tool"),
        hideFromChannelProgress: false,
      };
      const onEvent = vi.fn<NonNullable<ReturnType<typeof createTestParams>["onAgentEvent"]>>();
      const onToolResult = vi.fn();
      const onAgentToolResult = vi.fn();
      const { harness, run } = await startTool([hiddenTool, visibleTool], {
        onAgentEvent: onEvent,
        onToolResult,
        onAgentToolResult,
        verboseLevel,
        ...(forced ? { shouldEmitToolResult: () => true, shouldEmitToolOutput: () => true } : {}),
        timeoutMs: MAX_TIMER_TIMEOUT_MS,
        clock: outcome === "timeout",
      });
      try {
        await run.waitForTurnAccepted();
        const response = callTool(harness, hiddenTool.name, "hidden");
        if (outcome === "timeout") {
          await pending.started;
          await vi.advanceTimersByTimeAsync(90_000);
        }
        await expect(response).resolves.toMatchObject({ success: outcome === "success" });
        expect(onToolResult).not.toHaveBeenCalled();
        expect(
          onEvent.mock.calls
            .map(([event]) => event)
            .filter((event) => event.stream === "tool" && event.data?.toolCallId === "hidden"),
        ).toEqual([]);
        expect(onAgentToolResult).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: hiddenTool.name,
            isError: outcome !== "success",
          }),
        );
        await expect(callTool(harness, visibleTool.name, "visible")).resolves.toMatchObject({
          success: true,
        });
        expect(onToolResult).toHaveBeenCalled();
        expect(onToolResult.mock.calls.every(([payload]) => !/hidden/i.test(payload.text))).toBe(
          true,
        );
        expect(
          onEvent.mock.calls.some(
            ([event]) => event.stream === "tool" && event.data?.toolCallId === "visible",
          ),
        ).toBe(true);
        await completeRun(harness, run);
      } finally {
        pending.finish();
        vi.useRealTimers();
      }
    },
  );
});
