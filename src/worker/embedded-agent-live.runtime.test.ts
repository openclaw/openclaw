import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkerLiveEventSchema,
  type WorkerLiveEvent,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import { buildExecApprovalPendingToolResult } from "../agents/bash-tools.exec-host-shared.js";
import {
  jsonTool,
  resultDetails,
  resetCodeModeTestState,
} from "../agents/code-mode.test-support.js";
import { recordModelFallbackStop } from "../agents/failover-error.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../agents/harness/tool-surface-bridge.js";
import type { AgentSessionEvent } from "../agents/sessions/agent-session.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { fakeTool } from "../agents/test-helpers/fake-tool.js";
import { projectStandaloneToolActivity } from "../infra/agent-activity-events.js";
import { readAgentAssistantSource } from "../infra/agent-events.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { testing as sessionTesting } from "../sessions/session-controller.test-support.js";
import { createWorkerLiveRuntime } from "./embedded-agent-live.runtime.js";

const tool = { toolCallId: "tool-1", toolName: "read" };
type Message = ReturnType<typeof makeAgentAssistantMessage>;
const textMessage = (text: string) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }] });

function liveFixture(preview = true, readTargets?: Parameters<typeof createWorkerLiveRuntime>[1]) {
  const emitted: WorkerLiveEvent[] = [];
  const runtime = createWorkerLiveRuntime(
    {
      enqueuePreview: (event) => {
        if (preview) {
          emitted.push(event);
        }
        return preview;
      },
      emitTerminal: async (event) => void emitted.push(event),
    },
    readTargets,
  );
  return {
    emitted,
    runtime,
    send: runtime.handleSessionEvent,
    start: (message: Message) => runtime.handleSessionEvent({ type: "message_start", message }),
    finish: (message: Message) => runtime.handleSessionEvent({ type: "message_end", message }),
    update: (message: Message, delta: string, kind: "text" | "thinking" = "text") =>
      runtime.handleSessionEvent({
        type: "message_update",
        message,
        assistantMessageEvent:
          kind === "text"
            ? { type: "text_delta", contentIndex: 0, delta }
            : { type: "thinking_delta", contentIndex: 0, delta, partial: message },
      }),
    end: (message: Message) =>
      runtime.handleSessionEvent({ type: "agent_end", messages: [message], willRetry: false }),
    fail: (error: Error, aborted = false) => runtime.enqueueRunFailure({ error, aborted }),
  };
}

describe("createWorkerLiveRuntime", () => {
  afterEach(() => vi.useRealTimers());

  it("forwards native tool attempts without sending the worker session", async () => {
    const { emitted, runtime } = liveFixture();
    const nativeTool = wrapToolWithBeforeToolCallHook(fakeTool("read", "Read"), {
      runId: "worker-turn",
      sessionId: "untrusted-worker-session",
      reportToolAttempt: runtime.reportToolAttempt,
    });
    await nativeTool.execute("call-1", {});
    const attemptId = emitted.find((event) => event.kind === "exec_audit")?.payload.attemptId;
    expect(attemptId).toEqual(expect.any(String));
    const identity = { name: "read", toolCallId: "call-1", attemptId };
    expect(emitted).toEqual([
      { kind: "exec_audit", payload: { ...identity, phase: "attempt_started" } },
      {
        kind: "exec_audit",
        payload: { ...identity, phase: "attempt_completed", outcome: "succeeded" },
      },
    ]);
  });

  it("publishes a Code Mode guest's pending host call with its own tool name and ID", async () => {
    const operation = createReplyOperation({
      sessionKey: "agent:main:worker-host",
      sessionId: "worker-host",
      resetTriggered: false,
    });
    const attempt = operation.watchdog.attachAttempt({ assertCurrent() {} });
    const events: WorkerLiveEvent[] = [];
    const live = createWorkerLiveRuntime({
      enqueuePreview(event) {
        events.push(event);
        if (event.kind === "tool" && event.payload.phase !== "update") {
          attempt.toolEvent({
            toolName: event.payload.name,
            toolCallId: event.payload.toolCallId,
            phase: event.payload.phase === "start" ? "start" : "end",
          });
        }
        return true;
      },
      emitTerminal: async () => {},
    });
    const started = createDeferred();
    const release = createDeferred();
    const target = jsonTool("host_wait", {});
    target.execute = async () => {
      started.resolve();
      await release.promise;
      return { content: [], details: {} };
    };
    const runtime = createAgentHarnessToolSurfaceRuntimeCore({
      agentId: "main",
      sessionId: "worker-host",
      sessionKey: operation.key,
      runId: "worker-host",
      config: { tools: { codeMode: true } },
      modelToolsEnabled: true,
      executeTool: live.executeTool,
    });
    try {
      const { tools } = runtime.compactTools([target]);
      const exec = tools.find((entry) => entry.name === "exec")!;
      const execution = exec.execute("guest-call", { code: "return await host_wait({});" });
      await started.promise;
      expect(operation.watchdog.snapshot().tools).toMatchObject([
        {
          toolName: "host_wait",
          toolCallId: expect.stringMatching(/^tool_call:guest-call:[^:]+:host_wait:1$/),
        },
      ]);
      expect(events.filter((event) => event.kind === "tool")).toMatchObject([
        {
          payload: {
            phase: "start",
            name: "host_wait",
            args: null,
            toolCallId: expect.stringMatching(/^tool_call:guest-call:[^:]+:host_wait:1$/),
            parentToolCallId: "guest-call",
          },
        },
      ]);
      expect(events.every((event) => Value.Check(WorkerLiveEventSchema, event))).toBe(true);
      release.resolve();
      expect(resultDetails(await execution).status).toBe("completed");
      expect(operation.watchdog.snapshot().tools).toEqual([]);
      expect(events.at(-1)).toMatchObject({
        kind: "tool",
        payload: { phase: "result", result: null },
      });
    } finally {
      release.resolve();
      runtime.cleanup();
      operation.complete();
      sessionTesting.resetSessionControllerForTest();
      await resetCodeModeTestState();
    }
  });

  it.each(["openclaw:core:exec", " openclaw:core:exec "])(
    "retains the target and a bounded command when a dispatched start overflows: %j",
    (id) => {
      const { send, emitted } = liveFixture();
      const command = "echo draft\n".repeat(4_000);
      send({
        type: "tool_execution_start",
        toolName: "dispatch_action",
        toolCallId: "check",
        args: { id, args: { command, env: { LANG: "C" } } },
      });
      expect(emitted[0]).toMatchObject({
        kind: "tool",
        payload: {
          phase: "start",
          args: {
            id: "openclaw:core:exec",
            args: { command: expect.stringMatching(/^echo draft\n[\s\S]*…$/u) },
          },
        },
      });
      expect(JSON.stringify(emitted)).not.toContain("LANG");
      expect(Buffer.byteLength(JSON.stringify(emitted))).toBeLessThan(5 * 1024);
      expect(Value.Check(WorkerLiveEventSchema, emitted[0])).toBe(true);
    },
  );

  it.each(["exec", "dispatch_action"])(
    "keeps a blocked %s visible across the worker result size limit",
    (toolName) => {
      const target = { id: "openclaw:core:exec", name: "exec", source: "openclaw" };
      const input = { command: "check report" };
      const args = toolName === "exec" ? input : { id: target.id, args: input };
      const { emitted, send } = liveFixture();
      for (const size of [8, 40_000]) {
        const refusal = { status: "blocked", reason: "x".repeat(size) };
        const details =
          toolName === "exec"
            ? refusal
            : { tool: target, result: { details: refusal }, status: "blocked" };
        send({
          type: "tool_execution_end",
          toolName,
          toolCallId: "check-" + size,
          isError: true,
          result: { content: [{ type: "text", text: "Not permitted" }], details },
        });
        const event = emitted.at(-1);
        if (event?.kind !== "tool" || event.payload.phase !== "result") {
          throw new Error("Expected a worker result");
        }
        expect(projectStandaloneToolActivity({ ...event.payload, args })).toMatchObject({
          name: "exec",
          status: "blocked",
        });
        expect(Value.Check(WorkerLiveEventSchema, event)).toBe(true);
        if (size === 40_000) {
          expect(event.payload.result).toEqual({
            truncated: true,
            preview: "Not permitted",
            details:
              toolName === "exec" ? { status: "blocked" } : { tool: target, status: "blocked" },
          });
        }
      }
    },
  );

  it.each(["approval-pending", "approval-unavailable"] as const)(
    "keeps direct %s blocked across the worker result size limit",
    (status) => {
      const { emitted, send } = liveFixture();
      const pending = status === "approval-pending";
      for (const size of [1, 6_000]) {
        const command = "check " + "report ".repeat(size);
        const result = buildExecApprovalPendingToolResult({
          host: "gateway",
          command,
          cwd: undefined,
          warningText: "",
          approvalId: "sample-approval",
          approvalSlug: "sample",
          expiresAtMs: 60_000,
          initiatingSurface: { kind: "enabled", channel: undefined, channelLabel: "Web UI" },
          sentApproverDms: false,
          unavailableReason: pending ? null : "no-approval-route",
        });
        expect(result.details.status).toBe(status);
        send({
          type: "tool_execution_end",
          toolName: "exec",
          toolCallId: "approval-" + size,
          isError: !pending,
          result,
        });
        const event = emitted.at(-1);
        if (event?.kind !== "tool" || event.payload.phase !== "result") {
          throw new Error("Expected a direct command result");
        }
        expect(projectStandaloneToolActivity(event.payload).status).toBe("blocked");
        expect(Value.Check(WorkerLiveEventSchema, event)).toBe(true);
        if (size === 6_000) {
          expect(event.payload.result).toEqual({
            truncated: true,
            preview: expect.any(String),
            details: { status },
          });
          expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThan(32 * 1024);
        }
      }
    },
  );

  it("keeps oversized poll receipts quiet without hiding a nonzero exit or a process log", () => {
    const { send, emitted } = liveFixture();
    const text = "build log\n".repeat(4_000);
    for (const [id, details] of [
      ["running", { status: "running", sessionId: "job", aggregated: text }],
      ["done", { status: "completed", sessionId: "job", aggregated: text, exitCode: 0 }],
      ["failed", { status: "completed", sessionId: "job", aggregated: text, exitCode: 2 }],
      ["log", { status: "completed", sessionId: "job", output: text, totalLines: 4_000 }],
    ] as const) {
      send({
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "process",
        isError: false,
        result: { content: [{ type: "text", text }], details },
      });
    }
    expect(
      emitted.flatMap((event) =>
        event.kind === "tool" && event.payload.hideFromChannelProgress
          ? [event.payload.toolCallId]
          : [],
      ),
    ).toEqual(["running", "done"]);
    expect(emitted[2]).toMatchObject({ payload: { result: { details: { exitCode: 2 } } } });
    expect(emitted.every((event) => Value.Check(WorkerLiveEventSchema, event))).toBe(true);
  });

  it("keeps the verified process target on oversized dispatched log results", () => {
    const { emitted, send } = liveFixture();
    const output = "build log\n".repeat(4_000);
    const target = { id: "openclaw:core:process", name: "process", source: "openclaw" };
    send({
      type: "tool_execution_end",
      toolCallId: "log",
      toolName: "dispatch_action",
      isError: false,
      result: {
        content: [{ type: "text", text: output }],
        details: {
          tool: target,
          result: {
            content: [{ type: "text", text: output }],
            details: { status: "completed", sessionId: "job", output, totalLines: 4_000 },
          },
        },
      },
    });
    expect(emitted).toMatchObject([
      {
        payload: {
          result: { details: { tool: target }, preview: expect.stringMatching(/^build log/u) },
        },
      },
    ]);
    expect(JSON.stringify(emitted)).not.toContain(output);
    expect(Value.Check(WorkerLiveEventSchema, emitted[0])).toBe(true);
  });

  it("keeps the known tool separate from a flat name argument", () => {
    const target = { id: "openclaw:core:exec", name: "exec" };
    const { emitted, send } = liveFixture(true, () => [target]);
    const args = { id: target.id, name: "report", command: "check draft" };
    send({ type: "tool_execution_start", toolName: "dispatch_action", toolCallId: "call", args });
    expect(emitted[0]).toMatchObject({
      payload: { args: { id: target.id, args: { name: "report", command: "check draft" } } },
    });
    expect(args).toEqual({ id: target.id, name: "report", command: "check draft" });
  });

  it("does not use serialized diagnostics as a preview for a textless failure", () => {
    const { emitted, send } = liveFixture();
    send({
      type: "tool_execution_end",
      toolCallId: "report",
      toolName: "read",
      isError: true,
      result: { content: [], details: { trace: "diagnostic".repeat(5_000) } },
    });
    expect(emitted[0]).toMatchObject({ payload: { isError: true, result: { truncated: true } } });
    expect(JSON.stringify(emitted)).not.toContain("diagnostic");
  });

  it("previews only the visible text of oversized catalog reads", () => {
    const { emitted, send } = liveFixture();
    const text = "draft\n".repeat(7_000);
    send({
      type: "tool_execution_end",
      toolCallId: "report",
      toolName: "dispatch_action",
      isError: false,
      result: {
        content: [{ type: "text", text }],
        details: {
          tool: { id: "openclaw:core:read", source: "openclaw", name: "read" },
          result: { content: [{ type: "text", text: "internal copy" }] },
        },
      },
    });
    expect(emitted[0]).toMatchObject({
      payload: { result: { truncated: true, preview: expect.stringMatching(/^draft\ndraft\n/u) } },
    });
    expect(Buffer.byteLength(JSON.stringify(emitted))).toBeLessThan(10 * 1024);
    expect(JSON.stringify(emitted)).not.toContain("internal copy");
  });

  it("previews output rather than the serialized envelope on oversized command results", () => {
    const { emitted, send } = liveFixture();
    const text = "checking draft\n".repeat(3_000);
    send({
      type: "tool_execution_end",
      toolCallId: "check",
      toolName: "exec",
      isError: false,
      result: {
        content: [{ type: "text", text }],
        details: { status: "completed", exitCode: 2, exitReason: "exit", aggregated: text },
      },
    });
    expect(emitted).toMatchObject([
      {
        kind: "tool",
        payload: {
          phase: "result",
          result: {
            truncated: true,
            preview: expect.stringMatching(/^checking draft\n[\s\S]*…$/u),
            details: { status: "completed", exitCode: 2, exitReason: "exit" },
          },
        },
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(emitted))).toBeLessThan(32 * 1024);
  });

  it("uses visible dispatcher output, not its nested copy, for large command previews", () => {
    const { send, emitted } = liveFixture();
    send({
      type: "tool_execution_end",
      toolName: "dispatch_action",
      toolCallId: "wrapper",
      isError: false,
      result: {
        content: [{ type: "text", text: "Visible draft" }],
        details: {
          tool: { id: "openclaw:core:exec", source: "openclaw", name: "exec" },
          result: {
            content: [{ type: "text", text: "inner copy".repeat(5_000) }],
            details: { status: "completed", exitCode: 2 },
          },
        },
      },
    });
    expect(emitted[0]).toMatchObject({
      payload: {
        result: { preview: "Visible draft", details: { result: { details: { exitCode: 2 } } } },
      },
    });
  });

  it("resolves flat targets before bounding a worker start, without guessing on conflicts", () => {
    const exec = { id: "openclaw:core:exec", name: "exec" };
    const read = { id: "openclaw:core:read", name: "read" };
    const { emitted: events, send } = liveFixture(true, () => [exec, read]);
    const command = "wc -l draft.txt";
    const flat = { id: "draft-report", toolId: exec.id, command };
    const conflict = { id: read.id, toolId: exec.id, command };
    const nested = { id: read.id, name: exec.name, args: { path: "draft.txt" } };
    for (const args of [flat, conflict, nested, { ...flat, command: command.repeat(3_000) }]) {
      send({
        type: "tool_execution_start",
        toolName: "dispatch_action",
        toolCallId: "check-" + events.length,
        args,
      });
    }
    expect(events).toMatchObject([
      { payload: { args: { id: exec.id, args: { id: "draft-report", command } } } },
      { payload: { args: conflict } },
      { payload: { args: nested } },
      {
        payload: {
          args: {
            id: exec.id,
            truncated: true,
            args: { command: expect.stringMatching(/^wc -l draft\.txt.*…$/u) },
          },
        },
      },
    ]);
    expect(flat.id).toBe("draft-report");
    expect(events.every((event) => Value.Check(WorkerLiveEventSchema, event))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(events.at(-1)))).toBeLessThan(5 * 1024);
  });

  it("retains commands supplied via the dispatch input alias on overflowing starts", () => {
    const { send, emitted } = liveFixture();
    send({
      type: "tool_execution_start",
      toolName: "dispatch_action",
      toolCallId: "check",
      args: { id: "openclaw:core:exec", input: { command: "check draft\n".repeat(4_000) } },
    });
    expect(emitted[0]).toMatchObject({
      payload: { args: { args: { command: expect.stringMatching(/^check draft\n/u) } } },
    });
  });

  it("keeps the catalog target when the dispatcher input is larger than the preview", () => {
    const { send, emitted } = liveFixture();
    send({
      type: "tool_execution_start",
      toolName: "dispatch_action",
      toolCallId: "dispatcher",
      args: { args: { content: "draft ".repeat(6_000) }, id: "openclaw:core:write" },
    });
    expect(emitted[0]).toMatchObject({
      payload: { args: { truncated: true, id: "openclaw:core:write" } },
    });
    expect(Buffer.byteLength(JSON.stringify(emitted[0]))).toBeLessThan(5 * 1024);
    expect(Value.Check(WorkerLiveEventSchema, emitted[0])).toBe(true);
  });

  it("preserves a matching parent link when only the command arguments need to shrink", () => {
    const { send, emitted } = liveFixture();
    send(
      {
        type: "tool_execution_start",
        toolName: "exec",
        toolCallId: "child",
        args: { command: "echo draft\n".repeat(4_000) },
      },
      "dispatcher",
    );
    expect(emitted).toMatchObject([
      {
        kind: "tool",
        payload: {
          phase: "start",
          parentToolCallId: "dispatcher",
          args: { command: expect.stringMatching(/^echo draft\n[\s\S]*…$/u) },
        },
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(emitted[0]))).toBeLessThanOrEqual(32 * 1024);
    expect(Value.Check(WorkerLiveEventSchema, emitted[0])).toBe(true);
  });

  it("runs a catalog tool when its parent call ID does not fit in the start frame", async () => {
    const { emitted, runtime } = liveFixture();
    const result = await runtime.executeTool({
      tool: jsonTool("host_wait", { waited: true }),
      toolId: "openclaw:core:host_wait",
      toolName: "host_wait",
      source: "openclaw",
      toolCallId: "tool_call:parent:host_wait:1",
      parentToolCallId: "p".repeat(32 * 1024),
      input: {},
      acceptResultBeforeProjection: async (accepted) => accepted,
    });
    expect(resultDetails(result)).toEqual({ waited: true });
    const identity = { name: "host_wait", toolCallId: "tool_call:parent:host_wait:1" };
    expect(emitted).toEqual([
      { kind: "tool", payload: { ...identity, phase: "start", args: null } },
      { kind: "tool", payload: { ...identity, phase: "result", isError: false, result: null } },
    ]);
    expect(emitted.every((event) => Value.Check(WorkerLiveEventSchema, event))).toBe(true);
  });

  it.each(["text", "thinking"] as const)(
    "paces %s previews and flushes their exact delta before tool activity",
    (kind) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000);
      const { emitted, start, finish, update, send } = liveFixture();
      const message = makeAgentAssistantMessage({ content: [] });
      start(message);
      let text = "";
      const append = (delta: string, time: number) => {
        vi.setSystemTime(time);
        text += delta;
        message.content =
          kind === "text" ? [{ type: "text", text }] : [{ type: "thinking", thinking: text }];
        update(message, delta, kind);
      };
      append("A", 1_000);
      append("界", 1_020);
      append("é", 1_040);
      expect(emitted).toHaveLength(1);
      append("\n", 1_075);
      append("end", 1_080);
      expect(emitted).toHaveLength(2);
      send({ type: "tool_execution_start", ...tool, args: {} });
      finish(message);
      const itemId = readAgentAssistantSource(message)?.itemId;
      expect(emitted).toEqual([
        ...[
          ["A", "A"],
          ["A界é\n", "界é\n"],
          ["A界é\nend", "end"],
        ].map(([snapshot, delta]) => ({
          kind: kind === "text" ? "assistant" : "thinking",
          payload: { text: snapshot, delta, itemId },
        })),
        { kind: "tool", payload: { phase: "start", name: "read", toolCallId: "tool-1", args: {} } },
      ]);
      expect(message.content).toEqual(
        kind === "text"
          ? [{ type: "text", text: "A界é\nend" }]
          : [{ type: "thinking", thinking: "A界é\nend" }],
      );
    },
  );

  it.each(["aborted", "error", "stop"] as const)(
    "handles an empty %s final after checked text was streamed",
    async (stopReason) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { emitted, runtime, start, finish, update, end } = liveFixture();
      const message = textMessage("Checked partial reply.");
      start(message);
      update(message, "Checked partial reply.");
      const pending = textMessage("Checked partial reply. More.");
      update(pending, " More.");
      expect(emitted).toHaveLength(1);
      const terminal = makeAgentAssistantMessage({ content: [], stopReason });
      finish(terminal);
      expect(
        emitted.filter((event) => event.kind === "assistant").map((event) => event.payload),
      ).toEqual([
        expect.objectContaining({ text: "Checked partial reply." }),
        expect.objectContaining({ text: "Checked partial reply. More.", delta: " More." }),
        ...(stopReason === "aborted" ? [] : [expect.objectContaining({ text: "", replace: true })]),
      ]);
      end(terminal);
      await runtime.emitTerminal();
      expect(emitted.at(-1)).toMatchObject({
        kind: "lifecycle",
        payload: { phase: "finishing", stopReason },
      });
    },
  );

  it("flushes late commentary metadata before starting a new assistant occurrence", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { emitted, start, finish, update, send } = liveFixture();
    const message = textMessage("Checking");
    start(message);
    update(message, "Checking");
    message.content = [{ type: "text", text: "Checking a detail." }];
    update(message, " a detail.");
    message.content = [
      {
        type: "text",
        text: "Checking a detail.",
        textSignature: '{"v":1,"id":"commentary-1","phase":"commentary"}',
      },
    ];
    send({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "text_end",
        contentIndex: 0,
        content: "Checking a detail.",
        partial: message,
      },
    });
    const final = textMessage("The answer.");
    start(final);
    finish(final);
    expect(emitted.map((event) => event.payload)).toEqual([
      { text: "Checking", delta: "Checking", itemId: readAgentAssistantSource(message)?.itemId },
      {
        text: "Checking a detail.",
        delta: " a detail.",
        phase: "commentary",
        itemId: readAgentAssistantSource(message)?.itemId,
      },
      {
        text: "The answer.",
        delta: "The answer.",
        itemId: readAgentAssistantSource(final)?.itemId,
      },
    ]);
    expect(readAgentAssistantSource(message)?.itemId).not.toBe(
      readAgentAssistantSource(final)?.itemId,
    );
  });

  it("keeps distinct reasoning occurrences through bounded worker payloads", () => {
    const { emitted, start, update } = liveFixture();
    const text = "Synthetic reasoning. ".repeat(2_000);
    const sources: string[] = [];
    for (let occurrence = 0; occurrence < 2; occurrence++) {
      const message = makeAgentAssistantMessage({
        content: [{ type: "thinking", thinking: text }],
      });
      start(message);
      update(message, text, "thinking");
      const source = readAgentAssistantSource(message);
      if (!source?.itemId) {
        throw new Error("Worker persistence requires the source occurrence");
      }
      sources.push(source.itemId);
    }
    expect(emitted.map((event) => Value.Check(WorkerLiveEventSchema, event))).toEqual([true, true]);
    expect(emitted.map((event) => event.payload)).toEqual(
      sources.map((itemId) => ({ itemId, text: expect.any(String), delta: expect.any(String) })),
    );
    expect(sources[0]).not.toBe(sources[1]);
    expect(emitted.every((event) => JSON.stringify(event).length < text.length)).toBe(true);
  });

  it("publishes attachment references only when the assistant message is complete", () => {
    const { emitted, start, finish, update } = liveFixture();
    const message = textMessage("MEDIA:./report.txt");
    start(message);
    update(message, "MEDIA:./report.txt");
    expect(emitted).toEqual([
      expect.objectContaining({
        payload: expect.not.objectContaining({ mediaUrls: expect.anything() }),
      }),
    ]);
    finish(message);
    expect(emitted.at(-1)).toMatchObject({
      kind: "assistant",
      payload: {
        text: "MEDIA:./report.txt",
        delta: "",
        mediaUrls: ["./report.txt"],
      },
    });
    expect(message.content).toEqual([{ type: "text", text: "MEDIA:./report.txt" }]);
  });

  it("redacts media payloads from tool diagnostics before cloud egress", () => {
    const { emitted, send } = liveFixture();
    const events: AgentSessionEvent[] = [
      {
        type: "tool_execution_start",
        ...tool,
        args: { type: "video", data: Buffer.from([1, 2, 3]) },
      },
      {
        type: "tool_execution_update",
        ...tool,
        args: {},
        partialResult: { mimeType: "audio/mpeg", blob: new Uint8Array([4, 5, 6]) },
      },
      {
        type: "tool_execution_end",
        ...tool,
        result: "failed data:video/mp4;base64,QUJDRA==",
        isError: true,
      },
    ];

    for (const event of events) {
      send(event);
    }
    expect(JSON.stringify(emitted)).not.toContain("QUJDRA==");
    expect(JSON.stringify(emitted)).not.toMatch(/"[0-9]+":(?:[0-9]+|\{)/u);
    expect(emitted).toHaveLength(3);
  });

  it.each([
    { stopReason: "error", cleanupFailed: false, expectedStopReason: "error" },
    { stopReason: "stop", cleanupFailed: true, expectedStopReason: "error" },
    { stopReason: "aborted", cleanupFailed: true, expectedStopReason: "aborted" },
  ] as const)(
    "preserves deferred $stopReason terminal after preview loss (cleanup failure: $cleanupFailed)",
    async ({ stopReason, cleanupFailed, expectedStopReason }) => {
      const { emitted, runtime, send, end, fail } = liveFixture(false);
      send({ type: "agent_start" });
      end(
        makeAgentAssistantMessage({
          content: [],
          stopReason,
          errorMessage: "inference failed data:video/mp4;base64,QUJDRA==",
        }),
      );
      if (cleanupFailed) {
        fail(new Error("cleanup failed data:video/mp4;base64,QUJDRA=="));
      }
      expect(emitted).toEqual([]);
      await runtime.emitTerminal();
      expect(emitted).toEqual([
        {
          kind: "lifecycle",
          payload: {
            phase: "finishing",
            startedAt: expect.any(Number),
            endedAt: expect.any(Number),
            stopReason: expectedStopReason,
            ...(expectedStopReason === "aborted" ? { aborted: true } : {}),
            error: expect.stringContaining(cleanupFailed ? "cleanup failed" : "inference failed"),
          },
        },
      ]);
      expect(JSON.stringify(emitted)).not.toContain("QUJDRA==");
    },
  );

  it.each([
    { recordedStop: false, aborted: false },
    { recordedStop: true, aborted: false },
    { recordedStop: false, aborted: true },
    { recordedStop: true, aborted: true },
  ])(
    "retains only recorded replay stops across terminal merges ($recordedStop, $aborted)",
    async ({ recordedStop, aborted }) => {
      const { emitted, runtime, end, fail } = liveFixture(false);
      const failure = Object.freeze(new Error("request timed out"));
      if (recordedStop) {
        recordModelFallbackStop(failure);
      }
      fail(new AggregateError([failure], "wrapper"));
      end(makeAgentAssistantMessage({ content: [], stopReason: aborted ? "aborted" : "stop" }));
      fail(new Error("later provider failure"));
      await runtime.emitTerminal();

      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.payload).toMatchObject({
        phase: "finishing",
        stopReason: aborted ? "aborted" : "error",
        error: "later provider failure",
      });
      if (recordedStop) {
        expect(emitted[0]?.payload).toHaveProperty("replayInvalid", true);
      } else {
        expect(emitted[0]?.payload).not.toHaveProperty("replayInvalid");
      }
    },
  );
  it("retains and redacts interruption errors before terminal cloud egress", async () => {
    const { emitted, runtime, fail } = liveFixture(false);

    fail(
      new AggregateError(
        [new Error(`native close failed data:video/mp4;base64,QUJDRA== ${"x".repeat(8_000)}`)],
        "Runtime-local inference lost Gateway admission",
      ),
      true,
    );
    await runtime.emitTerminal();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.payload).toMatchObject({
      phase: "finishing",
      stopReason: "aborted",
      aborted: true,
      error: expect.stringContaining(
        "Runtime-local inference lost Gateway admission | native close failed",
      ),
    });
    expect(JSON.stringify(emitted)).not.toContain("QUJDRA==");
    const event = emitted[0];
    if (event?.kind !== "lifecycle" || event.payload.phase !== "finishing") {
      throw new Error("expected a finishing event");
    }
    expect(Buffer.byteLength(event.payload.error ?? "", "utf8")).toBeLessThanOrEqual(4 * 1024);
  });
});
