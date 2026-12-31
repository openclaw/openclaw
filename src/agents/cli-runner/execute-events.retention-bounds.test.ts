import { describe, expect, it } from "vitest";
import type { AgentEventRuntimePayload } from "../../infra/agent-events.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import {
  MAX_RETAINED_TOOL_ARG_CHARS,
  MAX_TRACKED_TOOL_SUMMARIES,
  MAX_UNFINISHED_TOOL_CALLS,
} from "./execute-event-retention.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildToolTracking } from "./execute-events.tool-result-args.test-support.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

function buildContext(runId: string): PreparedCliRunContext {
  const backend = {
    command: "claude",
    args: [],
    output: "jsonl" as const,
    input: "stdin" as const,
    serialize: true,
  };
  return createPreparedCliContext(
    {
      provider: "claude-cli",
      model: "claude-haiku-4-5",
      runId,
      agentId: "main",
      sessionId: "session-retention",
      sessionKey: "agent:main:main",
    },
    { id: "claude-cli", config: backend, bundleMcp: false },
  );
}

function buildHandlers(runId: string) {
  const toolTracking = buildToolTracking();
  const handlers = createCliEventHandlers({
    context: buildContext(runId),
    toolTracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const events: AgentEventRuntimePayload[] = [];
  const dispose = onAgentEvent((event) => {
    if (event.runId === runId && event.stream === "tool") {
      events.push(event);
    }
  });
  return { handlers, toolTracking, events, dispose };
}

type Handlers = ReturnType<typeof createCliEventHandlers>;

function startTool(handlers: Handlers, toolCallId: string, args: Record<string, unknown>): void {
  handlers.emitParsedToolUseStart({ toolCallId, name: "Bash", kind: "tool_use", args });
}

function finishTool(handlers: Handlers, toolCallId: string): void {
  handlers.emitParsedToolResult({ toolCallId, name: "Bash", isError: false, result: "ok" });
}

function resultArgsFor(events: AgentEventRuntimePayload[], toolCallId: string): unknown {
  return events.find(
    (event) => event.data.phase === "result" && event.data.toolCallId === toolCallId,
  )?.data.args;
}

describe("cli event handler retention bounds", () => {
  it("bounds the arguments retained for tool calls whose result never arrives", () => {
    const { handlers, toolTracking, events, dispose } = buildHandlers("retention-args");
    const argChars = 2 * 1024 * 1024;
    const calls = 5;
    try {
      for (let index = 0; index < calls; index += 1) {
        startTool(handlers, `call-${index}`, { command: "x".repeat(argChars) });
      }
      expect(argChars * calls).toBeGreaterThan(MAX_RETAINED_TOOL_ARG_CHARS);
      finishTool(handlers, "call-0");
      finishTool(handlers, `call-${calls - 1}`);
      expect(resultArgsFor(events, "call-0")).toEqual({ command: "x".repeat(argChars) });
      expect(resultArgsFor(events, `call-${calls - 1}`)).toEqual({});
      expect(toolTracking.dropRetainedToolArgs).toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("bounds how many unfinished tool calls are tracked at once", () => {
    const { handlers, events, dispose } = buildHandlers("retention-unfinished");
    const calls = MAX_UNFINISHED_TOOL_CALLS * 2;
    try {
      for (let index = 0; index < calls; index += 1) {
        handlers.emitParsedToolUseStart({
          toolCallId: `call-${index}`,
          name: "Bash",
          kind: "tool_use",
          args: { command: `run ${index}` },
        });
      }
      finishTool(handlers, "call-0");
      finishTool(handlers, `call-${calls - 1}`);
      expect(resultArgsFor(events, "call-0")).toBeUndefined();
      expect(resultArgsFor(events, `call-${calls - 1}`)).toEqual({ command: `run ${calls - 1}` });
    } finally {
      dispose();
    }
  });

  it("bounds retained tool summaries while keeping the summary counts exact", () => {
    const { handlers, dispose } = buildHandlers("retention-summaries");
    const calls = MAX_TRACKED_TOOL_SUMMARIES + 512;
    try {
      for (let index = 0; index < calls; index += 1) {
        startTool(handlers, `call-${index}`, {});
        handlers.emitParsedToolResult({
          toolCallId: `call-${index}`,
          name: "Bash",
          isError: index % 2 === 0,
          result: "ok",
        });
      }
      expect(handlers.getToolSummary()).toEqual({
        calls,
        tools: ["Bash"],
        failures: calls / 2,
      });
    } finally {
      dispose();
    }
  });

  it("does not degrade an ordinary turn that stays well inside every bound", () => {
    const { handlers, toolTracking, events, dispose } = buildHandlers("retention-control");
    try {
      for (let index = 0; index < 8; index += 1) {
        startTool(handlers, `call-${index}`, { command: `run ${index}` });
      }
      for (let index = 0; index < 8; index += 1) {
        finishTool(handlers, `call-${index}`);
      }
      expect(resultArgsFor(events, "call-0")).toEqual({ command: "run 0" });
      expect(resultArgsFor(events, "call-7")).toEqual({ command: "run 7" });
      expect(handlers.getToolSummary()).toEqual({ calls: 8, tools: ["Bash"], failures: 0 });
      expect(toolTracking.dropRetainedToolArgs).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
