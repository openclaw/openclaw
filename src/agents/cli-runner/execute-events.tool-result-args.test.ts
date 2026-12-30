import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { attachInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { runCliAgentWithLifecycle } from "../../auto-reply/reply/agent-runner-cli-dispatch.js";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
  updateMcpLoopbackToolCallCapture,
} from "../../gateway/mcp-http.loopback-runtime.js";
import {
  type AgentEventRuntimePayload,
  emitAgentEvent,
  onAgentEvent,
} from "../../infra/agent-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createCliJsonlStreamingParser } from "../cli-output-stream.js";
import { claudeStopHookFeedback } from "../cli-output.test-helpers.js";
import { jsonResult } from "../tools/tool-results.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildContext, buildToolTracking } from "./execute-events.tool-result-args.test-support.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import type { PreparedCliRunContext } from "./types.js";

const cliDispatchState = vi.hoisted(() => ({ runCliAgentMock: vi.fn() }));
vi.mock("../cli-runner.js", () => ({
  runCliAgent: (...args: unknown[]) => cliDispatchState.runCliAgentMock(...args),
}));
afterEach(() => {
  cliDispatchState.runCliAgentMock.mockReset();
  resetGlobalHookRunner();
});

function eventFixture(context: PreparedCliRunContext, tracking = buildToolTracking()) {
  const handlers = createCliEventHandlers({
    context,
    toolTracking: tracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const events: AgentEventRuntimePayload[] = [];
  const dispose = onAgentEvent((event) => {
    if (event.runId === context.params.runId) {
      events.push(event);
    }
  });
  onTestFinished(dispose);
  const start = (
    toolCallId: string,
    name: string,
    args: Record<string, unknown> = {},
    kind: Parameters<typeof handlers.emitParsedToolUseStart>[0]["kind"] = "mcp_tool_use",
  ) => handlers.emitParsedToolUseStart({ toolCallId, name, args, kind });
  const emitResult = (toolCallId: string, name: string, isError = false, result?: unknown) =>
    handlers.emitParsedToolResult({ toolCallId, name, isError, result });
  const data = (stream: string, phase?: string) =>
    events
      .filter((event) => event.stream === stream && (!phase || event.data.phase === phase))
      .map((event) => event.data);
  return { handlers, events, start, emitResult, data };
}

function captureCompletions(matcher: readonly [string, ...string[]] = ["exec", "web_fetch"]) {
  const observed: unknown[] = [];
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "after_tool_call",
        matcher,
        handler: (event) => observed.push(event),
      },
    ]),
  );
  return observed;
}

function startRecord(id: string, name: string, input: Record<string, unknown>) {
  return (
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input }] },
    }) + "\n"
  );
}

function resultRecord(id: string, content: unknown, isError = false) {
  return (
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
    }) + "\n"
  );
}

function displayParser(handlers: ReturnType<typeof createCliEventHandlers>) {
  return createCliJsonlStreamingParser({
    providerId: "claude-cli",
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    onAssistantDelta: vi.fn(),
    onToolUseStart: handlers.emitCliDisplayToolUseStart,
    onToolResult: handlers.emitCliDisplayToolResult,
  });
}

function recallFixture(runId: string) {
  const context = buildContext(runId);
  context.turnTaint = { observed: false };
  const taint = vi.fn();
  context.params.onToolResultTaint = taint;
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture(runId, () => {});
  onTestFinished(() => tracking.finalizeCapture(() => {}));
  const call = { captureKey: runId, toolName: "memory_get", args: {} };
  const capture = () =>
    expectDefined(markMcpLoopbackToolCallStarted(call), "Missing loopback capture");
  const finish = (captureHandle: ReturnType<typeof capture>, classified: boolean) => {
    const result = jsonResult({ text: "note" });
    recordMcpLoopbackToolCallResult({
      ...call,
      captureHandle,
      outcome: "completed",
      result: classified
        ? attachInternalToolResultContentSource(result, "untrusted-memory")
        : result,
    });
    markMcpLoopbackToolCallFinished(captureHandle);
  };
  const { start, emitResult, data } = eventFixture(context, tracking);
  const sources = () => data("tool", "result").map((event) => event.resultContentSource);
  return { context, start, emitResult, sources, tracking, taint, capture, finish };
}

describe("cli tool result events", () => {
  const recallName = "mcp__openclaw__memory_get";

  it("retains turn-level quarantine without attributing identical calls", () => {
    for (const classified of [false, true]) {
      const cli = recallFixture(classified ? "mixed-recall" : "clean-recall");
      cli.start("a", recallName);
      cli.start("b", recallName);
      const first = cli.capture();
      const second = cli.capture();
      cli.finish(first, classified);
      cli.finish(second, false);
      for (const id of ["a", "b"]) {
        expect(cli.tracking.resolveCliLoopbackTerminalOutcome(id)).toEqual({ outcome: "unknown" });
        cli.emitResult(id, recallName);
      }
      expect(cli.sources()).toEqual([undefined, undefined]);
      expect(cli.taint).toHaveBeenCalledTimes(classified ? 1 : 0);
      expect(cli.context.turnTaint).toEqual({ observed: classified });
    }
  });

  it("uses the host recall source, not the CLI echo or a prior call", () => {
    const cli = recallFixture("conditional-recall");
    for (const id of ["quarantined", "clean"]) {
      cli.start(id, recallName);
      cli.finish(cli.capture(), id === "quarantined");
      cli.emitResult(id, recallName, false, { text: "note", resultContentSource: "network" });
    }
    expect(cli.sources()).toEqual(["untrusted-memory", undefined]);
  });
  it.each([
    "host",
    "host-blocks",
    "host-record",
    "node",
    "ambiguous",
    "late-ambiguous",
    "failed",
    "cli-error",
    "uncaptured",
    "no-details",
    "other-tool",
  ] as const)(
    "preserves only trusted, uniquely correlated browser routes in live results: %s",
    (mode) => {
      const context = buildContext(`browser-tab-${mode}`);
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture(context.params.runId, () => {});
      const { handlers, events } = eventFixture(context, tracking);
      const parser = createCliJsonlStreamingParser({
        providerId: "claude-cli",
        backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
        onAssistantDelta: vi.fn(),
        onToolUseStart: handlers.emitParsedToolUseStart,
        onToolResult: handlers.emitParsedToolResult,
      });
      const toolName = mode === "other-tool" ? "web_fetch" : "browser";
      const name = `mcp__openclaw__${toolName}`;
      const args = { action: "open", profile: "shared", targetUrl: "https://example.org/" };
      const browserTab = {
        targetId: "tab-shared",
        profile: "shared",
        target: mode === "node" ? "node" : "host",
        ...(mode === "node" ? { node: "node-1" } : {}),
        url: "https://example.org/",
        title: "Shared tab",
      };
      const cliText = [{ type: "text", text: "CLI result" }];
      const cliResult =
        mode === "host-blocks"
          ? cliText
          : mode === "host-record"
            ? { content: cliText, details: { cli: "kept" } }
            : "CLI result";
      try {
        parser.push(startRecord("tab", name, args));
        if (mode === "ambiguous") {
          parser.push(startRecord("peer", name, args));
        }
        if (mode !== "uncaptured") {
          const capture = markMcpLoopbackToolCallStarted({
            captureKey: context.params.runId,
            toolName,
            args,
          });
          if (!capture) {
            throw new Error("Expected loopback capture");
          }
          recordMcpLoopbackToolCallResult({
            captureHandle: capture,
            toolName,
            args,
            outcome: mode === "failed" ? "failed" : "completed",
            result: {
              content: "Gateway result",
              details: { ...(mode === "no-details" ? {} : { browserTab }), unrelated: "omit" },
            },
          });
          markMcpLoopbackToolCallFinished(capture);
        }
        if (mode === "late-ambiguous") {
          parser.push(startRecord("peer", name, args));
        }
        parser.push(resultRecord("tab", cliResult, mode === "cli-error"));
        const toolEvents = events.filter(
          (event) => event.stream === "tool" && event.data.toolCallId === "tab",
        );
        expect.soft(toolEvents.map((event) => [event.data.phase, event.data.name])).toEqual([
          ["start", toolName],
          ["result", toolName],
        ]);
        expect(toolEvents[1]?.data.result).toEqual(
          mode === "host-record"
            ? { content: cliText, details: { cli: "kept", browserTab } }
            : mode === "host" || mode === "host-blocks" || mode === "node"
              ? { content: cliText, details: { browserTab } }
              : "CLI result",
        );
      } finally {
        tracking.finalizeCapture(() => {});
      }
    },
  );

  it.each([
    { outcome: "blocked", deniedReason: "plugin-before-tool-call" },
    { outcome: "failed" },
  ] as const)("marks the turn only when a network call ran: $outcome", (outcome) => {
    const context = buildContext(`network-${outcome.outcome}`);
    context.turnTaint = { observed: false };
    context.resultContentSourceByToolName = new Map([["web_fetch", "network"]]);
    const captureKey = context.params.runId;
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture(captureKey, () => {});
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    const { start, emitResult } = eventFixture(context, tracking);
    const call = { toolName: "web_fetch", args: {} };
    start("fetch", "mcp__openclaw__web_fetch");
    const captureHandle = expectDefined(
      markMcpLoopbackToolCallStarted({ captureKey, ...call }),
      "Missing loopback capture",
    );
    recordMcpLoopbackToolCallResult({ captureHandle, ...call, ...outcome });
    markMcpLoopbackToolCallFinished(captureHandle);
    emitResult("fetch", "mcp__openclaw__web_fetch", true);
    expect(context.turnTaint.observed).toBe(outcome.outcome === "failed");
  });

  it.each(["completed", "failed"] as const)(
    "restores a loopback sign-in action on the %s result Claude relays as text",
    (outcome) => {
      const context = buildContext(`connect-live-${outcome}`);
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture(context.params.runId, () => {});
      const { handlers, events } = eventFixture(context, tracking);
      const parser = createCliJsonlStreamingParser({
        providerId: "claude-cli",
        backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
        onAssistantDelta: vi.fn(),
        onToolUseStart: handlers.emitParsedToolUseStart,
        onToolResult: handlers.emitParsedToolResult,
      });
      const toolName = "linear__connect";
      const mcpConnect = {
        serverName: "linear",
        authorizationUrl: "https://auth.example.test/authorize?state=fixture-state",
      };
      const text = [{ type: "text", text: "The user now sees a sign-in button for linear." }];
      try {
        parser.push(startRecord("connect", `mcp__openclaw__${toolName}`, {}));
        const capture = markMcpLoopbackToolCallStarted({
          captureKey: context.params.runId,
          toolName,
          args: {},
        });
        if (!capture) {
          throw new Error("Expected loopback capture");
        }
        recordMcpLoopbackToolCallResult({
          captureHandle: capture,
          toolName,
          args: {},
          outcome,
          result: { content: text, details: { mcpConnect } },
        });
        markMcpLoopbackToolCallFinished(capture);
        parser.push(resultRecord("connect", text, outcome === "failed"));
        const result = events.find(
          (event) => event.stream === "tool" && event.data.phase === "result",
        )?.data.result;
        expect(result).toEqual({ content: text, details: { mcpConnect } });
        expect(tracking.withExecutionEvidence({ text: "" }).latestMcpConnectAction).toEqual(
          mcpConnect,
        );
      } finally {
        tracking.finalizeCapture(() => {});
      }
    },
  );

  it("publishes Claude content blocks as the tool result's content", () => {
    const context = buildContext("spawn-receipt");
    const { handlers, events } = eventFixture(context);
    const parser = displayParser(handlers);
    const receipt = { status: "accepted", childSessionKey: "agent:main:subagent:child" };
    const blocks = [{ type: "text", text: JSON.stringify(receipt) }];
    parser.push(startRecord("spawn", "mcp__openclaw__sessions_spawn", { label: "Child" }));
    parser.push(
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "spawn", content: blocks }] },
      }) + "\n",
    );
    const result = events.find((event) => event.stream === "tool" && event.data.phase === "result")
      ?.data.result;
    expect(result).toEqual({ content: blocks });
  });

  it.each([undefined, "side-question"] as const)(
    "keeps input progress separate from execution in %s mode",
    (executionMode) => {
      const context = buildContext(`input-${executionMode ?? "normal"}`);
      context.params.executionMode = executionMode;
      context.params.onExecutionPhase = vi.fn();
      const tracking = buildToolTracking();
      const { handlers, events } = eventFixture(context, tracking);
      handlers.emitCliToolInputDelta({
        toolCallId: "write",
        name: "write",
        diff: { added: 2, removed: 0 },
      });
      handlers.finalizeParsedTools();
      expect(context.params.onExecutionPhase).not.toHaveBeenCalled();
      expect(tracking.handleCliToolUseStart).not.toHaveBeenCalled();
      expect(handlers.hasObservedCliActivity()).toBe(true);
      expect(events.map(({ stream, data }) => [stream, data.phase, data.diff])).toEqual(
        executionMode ? [] : [["tool", "input_delta", { added: 2, removed: 0 }]],
      );
    },
  );

  it.each([
    ["poll", "kill", false, false],
    ["kill", "poll", true, false],
    ["kill", "poll", false, true],
  ] as const)(
    "preserves raw %s args after executing %s (quiet=%s, error=%s)",
    (requested, executed, quiet, isError) => {
      const context = buildContext(`rewrite-${requested}`);
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture(context.params.runId, () => {});
      const { events, start, emitResult, data } = eventFixture(context, tracking);
      const args = { action: requested, sessionId: "job" };
      onTestFinished(() => tracking.finalizeCapture(() => {}));
      start("call", "mcp__openclaw__process", args);
      const capture = markMcpLoopbackToolCallStarted({
        captureKey: context.params.runId,
        toolName: "process",
        args,
      });
      if (!capture) {
        throw new Error("Expected loopback capture");
      }
      updateMcpLoopbackToolCallCapture(capture, {
        toolName: "process",
        args: { ...args, action: executed },
      });
      emitResult("call", "mcp__openclaw__process", isError, "result");
      const terminal = events.find(
        (event) => event.stream === "item" && event.data.phase === "end",
      );
      expect(Boolean(terminal?.data.hideFromChannelProgress)).toBe(quiet);
      expect(data("tool", "result")[0]?.args).toEqual(args);
      expect(data("tool", "result")[0]?.isError).toBe(isError);
      emitResult("call", "mcp__openclaw__process", false, "duplicate terminal");
      expect(data("tool", "result")[1]?.args).toBeUndefined();
    },
  );

  it("projects parsed loopback waits with canonical names without duplicating display result args", () => {
    const runId = "parsed-activity";
    const { handlers, events } = eventFixture(buildContext(runId));
    const parser = displayParser(handlers);
    handlers.emitCliCommentaryText("Let me check that for you.");
    expect(events).toMatchObject([
      {
        stream: "item",
        data: { kind: "preamble", phase: "end", progressText: "Let me check that for you." },
      },
    ]);
    for (const [toolCallId, name, args, isError, quiet] of [
      ["poll", "mcp__openclaw__process", { action: "poll", sessionId: "process-1" }, false, true],
      ["failed", "mcp__openclaw__process", { action: "poll", sessionId: "missing" }, true, false],
      ["kill", "mcp__openclaw__process", { action: "kill", sessionId: "process-1" }, false, false],
      ["yield", "mcp__openclaw__sessions_yield", {}, false, true],
      ["third-party", "mcp__other__sessions_yield", {}, false, false],
    ] as const) {
      parser.push(startRecord(toolCallId, name, args));
      parser.push(resultRecord(toolCallId, "raw result", isError));
      const operation = events.filter((event) => event.data.toolCallId === toolCallId);
      expect(operation.map((event) => [event.stream, event.data.phase])).toEqual([
        ["item", "start"],
        ["tool", "start"],
        ["tool", "result"],
        ["item", "end"],
      ]);
      expect(operation[2]?.data).toMatchObject({
        name: name.replace(/^mcp__openclaw__/, ""),
        result: "raw result",
        isError,
      });
      expect(operation[2]?.data.args).toBeUndefined();
      expect(operation[2]?.data.hideFromChannelProgress).toBeUndefined();
      expect(Boolean(operation[3]?.data.hideFromChannelProgress)).toBe(quiet);
      expect(operation[3]?.data.name).toBe(name.replace(/^mcp__openclaw__/, ""));
    }
    handlers.emitParsedToolResult({
      toolCallId: "poll",
      name: "mcp__openclaw__process",
      isError: false,
      result: "duplicate terminal",
    });
    expect(events.findLast((event) => event.stream === "tool")?.data.args).toBeUndefined();
  });

  it.each([false, true])(
    "delivers display-only native failures to canonical matchers unless isolated (%s)",
    async (isolatedCompletion) => {
      const observed = captureCompletions();
      const context = buildContext(`native-completion-${isolatedCompletion}`);
      if (isolatedCompletion) {
        context.params.isolatedCompletion = true;
      }
      const { handlers } = eventFixture(context, createCliToolTracking(context));
      handlers.emitCliDisplayToolUseStart({
        toolCallId: "native-fetch",
        name: "WebFetch",
        kind: "tool_use",
        args: { url: "https://example.com" },
      });
      handlers.emitCliDisplayToolResult({
        toolCallId: "native-fetch",
        name: "WebFetch",
        isError: true,
        result: { error: "request failed" },
      });
      for (const name of ["mcp__openclaw__exec", "mcp_openclaw_exec"]) {
        handlers.emitParsedToolResult({ toolCallId: name, name, isError: false });
      }
      handlers.emitParsedToolResult({ toolCallId: "unknown-call", name: "", isError: false });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await vi.waitFor(() =>
        expect(observed).toMatchObject(
          isolatedCompletion
            ? []
            : [
                {
                  toolName: "web_fetch",
                  toolCallId: "native-fetch",
                  params: { url: "https://example.com" },
                  error: "request failed",
                },
              ],
        ),
      );
    },
  );

  it("keeps named result-only completions and duplicate claims scoped to their parser run", async () => {
    const observed = captureCompletions(["exec"]);
    const parsers = ["previous", "current"].map((runId) => {
      const context = buildContext(runId);
      const handlers = createCliEventHandlers({
        context,
        toolTracking: createCliToolTracking(context),
        getRunState: () => ({ failed: false, error: undefined }),
      });
      return createCliJsonlStreamingParser({
        backend: { command: "synthetic", output: "jsonl" },
        providerId: "synthetic-cli",
        parseJsonlEvent: (line) => ({
          kind: "toolResult",
          toolCallId: "reused-id",
          name: "Bash",
          result: line.trim(),
        }),
        onAssistantDelta: () => {},
        onDisplayToolResult: handlers.emitCliDisplayToolResult,
      });
    });
    parsers[1]?.push('{"output":"current"}\n{"output":"duplicate"}\n');
    parsers[0]?.push('{"output":"late previous"}\n');
    await vi.waitFor(() =>
      expect(observed).toMatchObject([
        {
          toolName: "exec",
          runId: "current",
          toolCallId: "reused-id",
          params: {},
          result: '{"output":"current"}',
        },
        {
          toolName: "exec",
          runId: "previous",
          toolCallId: "reused-id",
          params: {},
          result: '{"output":"late previous"}',
        },
      ]),
    );
  });
});

describe("CLI progress-card plan projection", () => {
  it.each(["replacement", "clear", "ambiguous"] as const)(
    "projects only unambiguous executed progress-card arguments: %s",
    (mode) => {
      const runId = `executed-plan-${mode}`;
      const context = buildContext(runId);
      context.resultContentSourceByToolName = new Map([["progress_card", "network"]]);
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture(runId, () => {});
      const { events, start, emitResult } = eventFixture(context, tracking);
      const plan = { plan: [{ step: "Prepared checklist", status: "in_progress" }] };
      const requested = mode === "replacement" ? {} : plan;
      const executed = mode === "clear" ? {} : plan;
      const name = "mcp__openclaw__progress_card";
      onTestFinished(() => tracking.finalizeCapture(() => {}));
      start("card", name, requested);
      if (mode === "ambiguous") {
        start("peer", name, requested);
      }
      const capture = markMcpLoopbackToolCallStarted({
        captureKey: runId,
        toolName: "progress_card",
        args: requested,
      });
      if (!capture) {
        throw new Error("Expected loopback capture");
      }
      updateMcpLoopbackToolCallCapture(capture, { toolName: "progress_card", args: executed });
      recordMcpLoopbackToolCallResult({
        captureHandle: capture,
        toolName: "progress_card",
        args: executed,
        outcome: "completed",
      });
      markMcpLoopbackToolCallFinished(capture);
      emitResult("card", name);
      const result = events.find(
        (event) => event.stream === "tool" && event.data.phase === "result",
      );
      expect(result?.data.resultContentSource).toBe("network");
      const plans = events.filter((event) => event.stream === "plan");
      if (mode === "ambiguous") {
        expect(plans).toEqual([]);
      } else {
        expect(plans).toHaveLength(1);
        expect(plans[0]?.data.steps).toEqual(mode === "clear" ? [] : plan.plan);
      }
      expect(
        events.find((event) => event.stream === "tool" && event.data.phase === "result")?.data.args,
      ).toEqual(requested);
    },
  );

  it.each([
    ["progress_card", false],
    ["mcp__openclaw__progress_card", true],
  ] as const)(
    "keeps parsed display-only %s clears outside tracked plan state (tracked result first: %s)",
    (name, trackedResultFirst) => {
      const runId = `display-clear-${name}`;
      const tracking = buildToolTracking();
      const { handlers, events, start, emitResult } = eventFixture(buildContext(runId), tracking);
      const parser = displayParser(handlers);
      start("tracked-plan", name, { plan: [{ step: "Keep working", status: "in_progress" }] });
      emitResult("tracked-plan", name);
      parser.push(startRecord("display-clear", name, {}));
      if (trackedResultFirst) {
        emitResult("display-clear", name);
      }
      parser.push(resultRecord("display-clear", "done"));
      if (!trackedResultFirst) {
        emitResult("display-clear", name);
      }
      const plans = () => events.filter((event) => event.stream === "plan");
      expect(plans()).toHaveLength(1);
      expect(plans()[0]?.data.steps).toEqual([{ step: "Keep working", status: "in_progress" }]);
      start("tracked-clear", name, {});
      emitResult("tracked-clear", name);
      expect(plans()).toHaveLength(2);
      expect(plans()[1]?.data.steps).toEqual([]);
    },
  );

  it.each(["failed", "malformed", "other MCP server", "uncorrelated", "side question"])(
    "does not fabricate plan state for %s results",
    (mode) => {
      const name = mode === "other MCP server" ? "mcp__other__progress_card" : "progress_card";
      const args = {
        plan: mode === "malformed" ? "not a plan" : [{ step: "Inspect", status: "pending" }],
      };
      const runId = "no-plan";
      const context = buildContext(runId);
      if (mode === "side question") {
        context.params.executionMode = "side-question";
      }
      const { handlers, events } = eventFixture(context);
      const start = { toolCallId: "card", name, kind: "mcp_tool_use" as const, args };
      if (mode !== "uncorrelated") {
        handlers.emitParsedToolUseStart(start);
      }
      const result = { toolCallId: "card", name, isError: mode === "failed", result: "receipt" };
      handlers.emitParsedToolResult(result);
      expect(events.filter((event) => event.stream === "plan")).toEqual([]);
      if (mode === "side question") {
        expect(events).toEqual([]);
      }
    },
  );
});

describe("CLI plan channel bridge", () => {
  it.each([
    ["progress_card", false],
    ["mcp__openclaw__update_plan", false],
    ["mcp__openclaw__progress_card", true],
  ] as const)("bridges %s without completing the run (suppressed=%s)", async (name, suppressed) => {
    const runId = "plan-bridge";
    const updates: unknown[] = [];
    cliDispatchState.runCliAgentMock.mockImplementationOnce(
      async (params: PreparedCliRunContext["params"]) => {
        const { start, emitResult } = eventFixture({ ...buildContext(runId), params });
        const complete = (id: string, args: Record<string, unknown>) => {
          start(id, name, args);
          emitResult(id, name);
          emitResult(id, name);
        };
        complete("plan", { plan: [{ step: "Inspect\u200b", status: "completed" }] });
        complete("clear", {});
        complete("replacement", { plan: [{ step: "Replacement", status: "in_progress" }] });
        emitResult("clear", name);
        emitAgentEvent({ runId: "unrelated", stream: "plan", data: { steps: ["Ignore"] } });
        return { payloads: [{ text: "Final task answer" }], meta: { durationMs: 1 } };
      },
    );
    const result = await runCliAgentWithLifecycle({
      runId,
      onPlanUpdate: async (update) => {
        updates.push(update.steps);
      },
      suppressAssistantBridge: suppressed,
      runParams: buildContext(runId).params,
    });
    expect(updates).toEqual(
      suppressed
        ? []
        : [
            [{ step: "Inspect", status: "completed" }],
            [],
            [{ step: "Replacement", status: "in_progress" }],
          ],
    );
    expect(result.payloads).toEqual([{ text: "Final task answer" }]);
  });
});

describe("CLI prepared live output", () => {
  it.each([
    { prior: "", commentary: false, deltaFirst: true },
    { prior: "Earlier answer.", commentary: false, deltaFirst: false },
    { prior: "Earlier answer.", commentary: true, deltaFirst: false },
  ])(
    "retracts only the rejected live draft before Stop (%j)",
    ({ prior, commentary, deltaFirst }) => {
      const { handlers, data } = eventFixture(buildContext("stop-hook-abort"));
      const parser = createCliJsonlStreamingParser({
        providerId: "claude-cli",
        backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
        onAssistantDelta: handlers.emitCliAssistantDelta,
        ...(commentary ? { onCommentaryText: handlers.emitCliCommentaryText } : {}),
      });
      const push = (record: unknown) => parser.push(JSON.stringify(record) + "\n");
      const snapshot = (id: string, text: string) =>
        push({
          type: "assistant",
          uuid: id,
          session_id: "native",
          message: { id, role: "assistant", stop_reason: null, content: [{ type: "text", text }] },
        });
      if (prior) {
        snapshot("earlier", prior);
      }
      if (deltaFirst) {
        push({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Rejected draft." },
          },
        });
      }
      snapshot("draft", "Rejected draft.");
      push({
        type: "stream_event",
        event: { type: "message_delta", delta: { stop_reason: "end_turn" } },
      });
      push({ type: "stream_event", event: { type: "message_stop" } });
      const draft = data("assistant").at(-1);
      expect(draft?.text).toContain("Rejected draft.");
      push(claudeStopHookFeedback);
      expect(data("assistant").at(-1)).toMatchObject({
        itemId: draft?.itemId,
        text: prior,
        delta: "",
        replace: true,
      });
      snapshot("rewrite", "Accepted rewrite.");
      push({ type: "stream_event", event: { type: "message_stop" } });
      const repaired = String(data("assistant").at(-1)?.text);
      expect(repaired).not.toContain("Rejected draft.");
      expect(repaired.startsWith(prior) && repaired.endsWith("Accepted rewrite.")).toBe(true);
    },
  );

  it("uses the current output replacements for commentary, streaming, and completion", () => {
    const context = buildContext("cli-live-output-policy");
    context.backendResolved.textTransforms = { output: [{ from: /MARKER/g, to: "first" }] };
    const { handlers, events } = eventFixture(context);
    handlers.emitCliCommentaryText("MARKER");
    context.backendResolved.textTransforms = { output: [{ from: /MARKER/g, to: "second" }] };
    handlers.emitCliAssistantDelta({ text: "MARKER", delta: "MARKER" });
    handlers.emitCliCompletedReply("MARKER", 0);
    expect(events.map((event) => event.data)).toEqual([
      expect.objectContaining({ progressText: "first" }),
      expect.objectContaining({ text: "second", delta: "second" }),
      expect.objectContaining({ completedText: "second" }),
    ]);
  });

  it("propagates hasRichContent from CLI message-tool sends into cron final-report collection", async () => {
    const { resolveSourceDeliveryOutcome } =
      await import("../../infra/outbound/source-delivery-plan.js");
    const { collectFinalCronMessageToolTargets } =
      await import("../../cron/isolated-agent/run-delivery-trace.js");
    const plan = {
      owner: "message_tool" as const,
      reason: "cron_announce" as const,
      target: { channel: "telegram", accountId: "default", to: "42" },
      normalFinal: "private" as const,
      messageTool: {
        enabled: true,
        force: false,
        requireExplicitTarget: true,
        requireExplicitTargetEvidence: true,
        finalByDefault: true,
      },
      fallback: { directDelivery: true, skipWhenMessageToolSentToTarget: true },
    };
    const resolvedDelivery = {
      ok: true as const,
      mode: "explicit" as const,
      channel: "telegram",
      accountId: "default",
      to: "42",
    };

    const { attachDeliveredMessageRichContent } =
      await import("../embedded-agent-message-delivery.js");
    const runCliSend = (
      runId: string,
      sends: Array<{ args: Record<string, unknown>; settledRichContent?: boolean }>,
    ) => {
      const context = buildContext(runId);
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture(runId, () => {});
      const { handlers } = eventFixture(context, tracking);
      try {
        for (const [index, entry] of sends.entries()) {
          const { args, settledRichContent } = entry;
          const callId = `msg-${index + 1}`;
          handlers.emitParsedToolUseStart({
            toolCallId: callId,
            name: "mcp__openclaw__message",
            args,
            kind: "mcp_tool_use",
          });
          const capture = expectDefined(
            markMcpLoopbackToolCallStarted({ captureKey: runId, toolName: "message", args }),
            "Expected loopback capture",
          );
          recordMcpLoopbackToolCallResult({
            captureHandle: capture,
            toolName: "message",
            args,
            outcome: "completed",
            result: attachDeliveredMessageRichContent(
              {
                content: [{ type: "text", text: '{"ok":true}' }],
                details: {
                  accountId: "default",
                  messageDelivery: {
                    status: "settled",
                    partialDelivery: false,
                    createdThreadIds: [],
                  },
                },
              },
              settledRichContent,
            ),
          });
          markMcpLoopbackToolCallFinished(capture);
          handlers.emitParsedToolResult({
            toolCallId: callId,
            name: "mcp__openclaw__message",
            isError: false,
            result: '{"ok":true}',
          });
        }
        return tracking.withExecutionEvidence({ text: "NO_REPLY" });
      } finally {
        tracking.finalizeCapture(() => {});
      }
    };

    const plainArgs = {
      action: "send",
      channel: "telegram",
      accountId: "default",
      target: "42",
      message: "HEARTBEAT_OK",
    };
    const richArgs = {
      ...plainArgs,
      presentation: {
        blocks: [
          {
            type: "buttons",
            buttons: [
              {
                label: "Open report",
                action: { type: "url", url: "https://claw.example/report" },
              },
            ],
          },
        ],
      },
    };
    const portableLocation = { latitude: 48.858844, longitude: 2.294351 };

    const plainOutput = runCliSend("cli-plain-heartbeat", [{ args: plainArgs }]);
    expect(plainOutput.messagingToolSentTargets).toEqual([
      expect.objectContaining({
        provider: "telegram",
        accountId: "default",
        to: "42",
        text: "HEARTBEAT_OK",
      }),
    ]);
    expect(plainOutput.messagingToolSentTargets?.[0]?.hasRichContent).toBeUndefined();
    expect(
      collectFinalCronMessageToolTargets({
        sourceDeliveryOutcome: resolveSourceDeliveryOutcome(plan, {
          didSendViaMessageTool: true,
          messageToolSentTargets: plainOutput.messagingToolSentTargets,
        }),
        resolvedDelivery,
      }),
    ).toEqual([]);

    const richOutput = runCliSend("cli-rich-heartbeat-button", [
      { args: richArgs, settledRichContent: true },
    ]);
    expect(richOutput.messagingToolSentTargets).toEqual([
      expect.objectContaining({
        provider: "telegram",
        accountId: "default",
        to: "42",
        text: "HEARTBEAT_OK",
        hasRichContent: true,
      }),
    ]);
    expect(
      collectFinalCronMessageToolTargets({
        sourceDeliveryOutcome: resolveSourceDeliveryOutcome(plan, {
          didSendViaMessageTool: true,
          messageToolSentTargets: richOutput.messagingToolSentTargets,
        }),
        resolvedDelivery,
      }),
    ).toEqual([{ channel: "telegram", accountId: "default", to: "42" }]);

    const discardedLocationOutput = runCliSend("cli-discarded-location-heartbeat", [
      {
        args: { ...plainArgs, location: portableLocation },
        settledRichContent: false,
      },
      {
        args: { ...plainArgs, location: "   " },
        settledRichContent: false,
      },
    ]);
    expect(
      discardedLocationOutput.messagingToolSentTargets?.map((target) => target.hasRichContent),
    ).toEqual([undefined]);
    expect(
      collectFinalCronMessageToolTargets({
        sourceDeliveryOutcome: resolveSourceDeliveryOutcome(plan, {
          didSendViaMessageTool: true,
          messageToolSentTargets: discardedLocationOutput.messagingToolSentTargets,
        }),
        resolvedDelivery,
      }),
    ).toEqual([]);

    const standaloneLocationOutput = runCliSend("cli-standalone-location", [
      {
        args: {
          action: "send",
          channel: "telegram",
          accountId: "default",
          target: "42",
          location: portableLocation,
        },
        settledRichContent: true,
      },
    ]);
    expect(standaloneLocationOutput.messagingToolSentTargets?.[0]?.hasRichContent).toBe(true);
    expect(
      collectFinalCronMessageToolTargets({
        sourceDeliveryOutcome: resolveSourceDeliveryOutcome(plan, {
          didSendViaMessageTool: true,
          messageToolSentTargets: standaloneLocationOutput.messagingToolSentTargets,
        }),
        resolvedDelivery,
      }),
    ).toEqual([{ channel: "telegram", accountId: "default", to: "42" }]);

    const mixedOutput = runCliSend("cli-plain-then-rich-heartbeat", [
      { args: plainArgs, settledRichContent: false },
      { args: richArgs, settledRichContent: true },
    ]);
    expect(mixedOutput.messagingToolSentTargets).toHaveLength(2);
    expect(
      collectFinalCronMessageToolTargets({
        sourceDeliveryOutcome: resolveSourceDeliveryOutcome(plan, {
          didSendViaMessageTool: true,
          messageToolSentTargets: mixedOutput.messagingToolSentTargets,
        }),
        resolvedDelivery,
      }),
    ).toEqual([{ channel: "telegram", accountId: "default", to: "42" }]);
  });

  it("does not uppercase the whole reply again for every streamed delta", () => {
    const { handlers, data } = eventFixture(buildContext("cli-long-reply"));
    const delta = "Checking the output stream. ";
    const deltas = 200;
    const toUpperCase = vi.spyOn(String.prototype, "toUpperCase");
    let text = "";
    for (let i = 0; i < deltas; i += 1) {
      text += delta;
      handlers.emitCliAssistantDelta({ text, delta });
    }
    const uppercased = toUpperCase.mock.contexts.join("").length;
    toUpperCase.mockRestore();
    expect(data("assistant")).toHaveLength(deltas);
    expect(data("assistant").at(-1)).toMatchObject({ text, delta });
    expect(uppercased).toBeLessThan(deltas * 64);
  });

  it("withholds possible controls before releasing the full leading-line suffix", () => {
    const token = "no_reply";
    const { handlers, events } = eventFixture(buildContext("cli-control-prefix"));
    handlers.emitCliAssistantDelta({ text: token.slice(0, 2), delta: token.slice(0, 2) });
    handlers.emitCliAssistantDelta({ text: token, delta: token.slice(2) });
    handlers.emitCliAssistantDelta({ text: `\n${token}  \n`, delta: "  \n" });
    handlers.emitCliCompletedReply(token, 0);
    handlers.emitCliCommentaryText(` \t${token}\n`);
    expect(events).toEqual([]);
    handlers.emitCliAssistantDelta({
      text: `${token}\n  Answer.\n`,
      delta: `${token}\n  Answer.\n`,
    });
    expect(events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ text: "  Answer.\n", delta: "  Answer.\n" }),
      }),
    ]);
  });
});
