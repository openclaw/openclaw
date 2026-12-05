// Correlated CLI tool results already carry their started args; display-only
// results must not duplicate that potentially large payload.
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
import { bindRunTurnTaintOwner } from "../embedded-agent-runner/run/turn-taint-state.js";
import { ToolInputError } from "../tool-input-error.js";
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
  return { start, emitResult, sources, tracking, taint, capture, finish };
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
        // Scalar CLI text becomes a text block so the Control UI still shows it as output.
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

  // A URL elicitation (-32042) reaches the CLI as a failed call whose result carries the action.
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
    // Claude reports a successful MCP result as bare blocks without `is_error`.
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

  it("marks native WebSearch and WebFetch results as network-sourced", () => {
    const context = buildContext("claude-native-network");
    const { handlers, events } = eventFixture(context);
    const parser = createCliJsonlStreamingParser({
      providerId: "claude-cli",
      backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
      onAssistantDelta: vi.fn(),
      onToolUseStart: handlers.emitParsedToolUseStart,
      onToolResult: handlers.emitParsedToolResult,
    });

    parser.push(startRecord("ws-native", "WebSearch", { query: "openclaw provenance" }));
    parser.push(resultRecord("ws-native", "search results"));
    parser.push(startRecord("wf-native", "WebFetch", { url: "https://example.org" }));
    parser.push(resultRecord("wf-native", "fetched page"));
    parser.push(startRecord("read-native", "Read", { file_path: "MEMORY.md" }));
    parser.push(resultRecord("read-native", "file contents"));
    parser.push(startRecord("read-mcp", "mcp__openclaw__read", { path: "MEMORY.md" }));
    parser.push(resultRecord("read-mcp", "file contents"));

    const toolResults = events
      .filter((event) => event.stream === "tool" && event.data.phase === "result")
      .map((event) => [event.data.toolCallId, event.data.resultContentSource]);

    expect(toolResults).toEqual([
      ["ws-native", "network"],
      ["wf-native", "network"],
      ["read-native", undefined],
      ["read-mcp", undefined],
    ]);
  });

  it("does not mark blocked loopback network calls as network-sourced", () => {
    const context = buildContext("claude-blocked-network");
    context.resultContentSourceByToolName = new Map([["web_search", "network"]]);
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture(context.params.runId, () => {});
    const { events, start, emitResult } = eventFixture(context, tracking);
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    const args = { query: "blocked" };

    start("ws-blocked", "mcp__openclaw__web_search", args);
    const capture = markMcpLoopbackToolCallStarted({
      captureKey: context.params.runId,
      toolName: "web_search",
      args,
    });
    if (!capture) {
      throw new Error("Expected loopback capture");
    }
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName: "web_search",
      args,
      outcome: "blocked",
      deniedReason: "before_tool_call",
    });
    markMcpLoopbackToolCallFinished(capture);
    emitResult("ws-blocked", "mcp__openclaw__web_search", true, "blocked");

    const resultEvent = events.find(
      (event) => event.stream === "tool" && event.data.phase === "result",
    );
    expect(resultEvent?.data.resultContentSource).toBeUndefined();
  });

  it.each([
    {
      name: "trusted preflight failure",
      error: () => new ToolInputError("missing key"),
      taints: false,
    },
    { name: "network failure", error: () => new Error("upstream 502"), taints: true },
  ])("taints the turn after a failed loopback web_search only for a $name", ({ error, taints }) => {
    const context = buildContext(`claude-failed-network-${taints}`);
    const operationalRunInstance = {};
    context.params.admittedRunContext = {
      operationalRunInstance,
    } as unknown as PreparedCliRunContext["params"]["admittedRunContext"];
    const owner = bindRunTurnTaintOwner(
      operationalRunInstance as Parameters<typeof bindRunTurnTaintOwner>[0],
    );
    context.resultContentSourceByToolName = new Map([["web_search", "network"]]);
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture(context.params.runId, () => {});
    const { events, start, emitResult } = eventFixture(context, tracking);
    onTestFinished(() => tracking.finalizeCapture(() => {}));
    const args = { query: "failed" };

    start("ws-failed", "mcp__openclaw__web_search", args);
    const capture = markMcpLoopbackToolCallStarted({
      captureKey: context.params.runId,
      toolName: "web_search",
      args,
    });
    if (!capture) {
      throw new Error("Expected loopback capture");
    }
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName: "web_search",
      args,
      outcome: "failed",
      result: error(),
    });
    markMcpLoopbackToolCallFinished(capture);
    emitResult("ws-failed", "mcp__openclaw__web_search", true, "failed");

    const resultEvent = events.find(
      (event) => event.stream === "tool" && event.data.phase === "result",
    );
    expect(resultEvent?.data.resultContentSource).toBe(taints ? "network" : undefined);
    expect(owner?.isTainted()).toBe(taints);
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
      // Neither ordering may promote a display-only start into authoritative plan state.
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

  it("withholds possible controls before releasing the full leading-line suffix", () => {
    const token = "no_reply";
    const { handlers, events } = eventFixture(buildContext("cli-control-prefix"));
    handlers.emitCliAssistantDelta({ text: token.slice(0, 2), delta: token.slice(0, 2) });
    handlers.emitCliAssistantDelta({ text: token, delta: token.slice(2) });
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
