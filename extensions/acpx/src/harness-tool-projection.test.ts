import { describe, expect, it } from "vitest";
import {
  createAcpHarnessToolProjector,
  normalizeAcpToolIdentity,
  type AcpToolCallEventInput,
  type AcpToolStreamEvent,
} from "./harness-tool-projection.js";

describe("normalizeAcpToolIdentity", () => {
  it("normalizes execute commands to bash with commandBearing and cwd", () => {
    const identity = normalizeAcpToolIdentity({
      kind: "execute",
      title: "ls -la /tmp",
      rawInput: {
        CommandLine: "git status --short",
        Cwd: "/workspace/repo",
        WaitMsBeforeAsync: 5000,
      },
    });
    expect(identity).toEqual({
      name: "bash",
      commandBearing: true,
      args: {
        CommandLine: "git status --short",
        Cwd: "/workspace/repo",
        WaitMsBeforeAsync: 5000,
        command: "git status --short",
        cwd: "/workspace/repo",
      },
    });
  });

  it("synthesizes bash command from program and args or title fallback", () => {
    expect(
      normalizeAcpToolIdentity({
        kind: "execute",
        title: "run",
        rawInput: { program: "npm", args: ["test", "--silent"] },
      }),
    ).toMatchObject({
      name: "bash",
      commandBearing: true,
      args: expect.objectContaining({ command: "npm test --silent" }),
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "execute",
        title: "pwd",
      }),
    ).toEqual({
      name: "bash",
      commandBearing: true,
      args: { command: "pwd" },
    });
  });

  it("normalizes read, write, edit, search, and fetch tool kinds", () => {
    expect(
      normalizeAcpToolIdentity({
        kind: "read",
        title: "File skills/demo/SKILL.md",
        locations: [{ path: "/workspace/skills/demo/SKILL.md", line: 1 }],
      }),
    ).toEqual({
      name: "read",
      commandBearing: false,
      args: { path: "/workspace/skills/demo/SKILL.md" },
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "read",
        title: "File notes/readme.md",
      }),
    ).toEqual({
      name: "read",
      commandBearing: false,
      args: { path: "notes/readme.md" },
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "edit",
        title: "File README.md",
        rawInput: { Path: "README.md", Content: "# Hello", Overwrite: true },
      }),
    ).toMatchObject({
      name: "write",
      commandBearing: false,
      args: expect.objectContaining({ path: "README.md", Content: "# Hello" }),
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "edit",
        title: "File README.md",
        rawInput: { Path: "README.md", Target: "a", Replacement: "b" },
      }),
    ).toMatchObject({
      name: "edit",
      commandBearing: false,
      args: expect.objectContaining({ path: "README.md" }),
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "search",
        title: "Web search",
        rawInput: { Query: "openclaw acpx" },
      }),
    ).toMatchObject({
      name: "web_search",
      commandBearing: false,
      args: expect.objectContaining({ query: "openclaw acpx" }),
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "search",
        title: "Search workspace",
        rawInput: { Pattern: "harness", SearchPath: "extensions/acpx" },
      }),
    ).toMatchObject({
      name: "search",
      commandBearing: false,
      args: expect.objectContaining({ pattern: "harness", path: "extensions/acpx" }),
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "fetch",
        title: "Fetch docs",
        rawInput: { uri: "https://example.com/docs" },
      }),
    ).toMatchObject({
      name: "web_fetch",
      commandBearing: false,
      args: expect.objectContaining({ url: "https://example.com/docs" }),
    });
  });

  it("normalizes MCP calls and fallback titles to valid identifier names", () => {
    expect(
      normalizeAcpToolIdentity({
        kind: "other",
        title: "MCP Tool memory_search",
        rawInput: {
          ServerName: "openclaw-memory",
          ToolName: "memory_search",
          Arguments: { query: "toolbox", maxResults: 3 },
        },
      }),
    ).toEqual({
      name: "openclaw-memory.memory_search",
      commandBearing: false,
      args: {
        query: "toolbox",
        maxResults: 3,
        serverName: "openclaw-memory",
        toolName: "memory_search",
      },
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "other",
        title: "MCP Tool lookup",
      }),
    ).toMatchObject({
      name: "mcp.lookup",
      commandBearing: false,
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "other",
        title: "Run update_steps",
        rawInput: { steps: [] },
      }),
    ).toMatchObject({
      name: "update_steps",
      commandBearing: false,
    });

    expect(
      normalizeAcpToolIdentity({
        kind: "other",
        title: "123 / weird tool title!!",
      }).name,
    ).toMatch(/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/);
  });
});

describe("createAcpHarnessToolProjector", () => {
  it("merges updates, avoids duplicate terminal emissions, and truncates oversized payloads", async () => {
    const events: AcpToolStreamEvent[] = [];
    const metas: Array<{
      toolName: string;
      toolCallId?: string;
      meta?: string;
      isError?: boolean;
    }> = [];
    const projector = createAcpHarnessToolProjector({
      label: "Google Antigravity",
      emitEvent: async (event) => {
        events.push(event);
      },
      syncToolMeta: (meta) => {
        const existing = metas.find((entry) => entry.toolCallId === meta.toolCallId);
        if (existing) {
          Object.assign(existing, meta);
        } else {
          metas.push(meta);
        }
      },
    });

    const baseCall: AcpToolCallEventInput = {
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call_1",
      kind: "execute",
      status: "pending",
      title: "Shell command",
      text: "Shell command (pending)",
    };
    await projector.observeToolCall(baseCall);
    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call_1",
      status: "in_progress",
      rawInput: { CommandLine: "echo hi", BigArg: "x".repeat(9000) },
      text: "Shell command (in_progress)",
    });
    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call_1",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "partial output" } }],
      text: "partial output",
    });
    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      rawOutput: { stdout: "y".repeat(12000), stderr: "" },
      text: "completed",
    });
    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      rawOutput: { stdout: "y".repeat(12000), stderr: "" },
      text: "completed",
    });

    expect(events.map((event) => `${event.stream}:${String(event.data.phase)}`)).toEqual([
      "item:start",
      "tool:start",
      "item:update",
      "tool:start",
      "tool:update",
      "item:update",
      "tool:result",
      "item:end",
    ]);

    const secondStart = events[3];
    expect(secondStart?.data.args).toMatchObject({
      command: "echo hi",
      BigArg: expect.stringContaining("...(truncated)"),
    });

    const terminalTool = events.find(
      (event) => event.stream === "tool" && event.data.phase === "result",
    );
    expect(terminalTool?.data).toMatchObject({
      name: "bash",
      toolCallId: "call_1",
      status: "completed",
      isError: false,
      commandBearing: true,
    });
    expect(String(terminalTool?.data.output)).toContain(
      "OpenClaw truncated Google Antigravity native tool output",
    );

    const transcript = projector.buildTranscriptMessages({
      requestId: "req-1",
      model: { api: "openai-completions", provider: "acp-antigravity", modelId: "gemini-4-neon" },
    });
    expect(transcript).toHaveLength(2);
    expect(transcript[0]).toMatchObject({
      idempotencyKey: "req-1:acp:tool:call_1:call",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "bash" }],
      },
    });
    expect(transcript[1]).toMatchObject({
      idempotencyKey: "req-1:acp:tool:call_1:result",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        isError: false,
      },
    });
  });

  it("sanitizes colliding non-ASCII toolCallIds and reconciles unfinished calls", async () => {
    const events: AcpToolStreamEvent[] = [];
    const metas: Array<{
      toolName: string;
      toolCallId?: string;
      meta?: string;
      isError?: boolean;
    }> = [];
    const projector = createAcpHarnessToolProjector({
      label: "Google Antigravity",
      emitEvent: async (event) => {
        events.push(event);
      },
      syncToolMeta: (meta) => {
        const existing = metas.find((entry) => entry.toolCallId === meta.toolCallId);
        if (existing) {
          Object.assign(existing, meta);
        } else {
          metas.push(meta);
        }
      },
    });

    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "bad id 1",
      kind: "think",
      status: "in_progress",
      title: "Thinking",
      text: "Thinking",
    });
    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "bad/id/1",
      kind: "other",
      status: "in_progress",
      title: "Other",
      text: "Other",
    });
    await projector.reconcileRemaining({ cancelled: true, denied: false });

    const callIds = [...new Set(metas.map((meta) => meta.toolCallId))];
    expect(callIds).toEqual(["bad_id_1", "bad_id_1_2"]);
    expect(metas.every((meta) => meta.isError === true)).toBe(true);
    const terminalEvents = events.filter(
      (event) => event.stream === "tool" && event.data.phase === "result",
    );
    expect(terminalEvents).toHaveLength(2);
    expect(terminalEvents.map((event) => event.data.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("retains unknown outcomes instead of success when unfinished tools settle without a terminal update", async () => {
    const events: AcpToolStreamEvent[] = [];
    const metas: Array<{
      toolName: string;
      toolCallId?: string;
      meta?: string;
      isError?: boolean;
    }> = [];
    const projector = createAcpHarnessToolProjector({
      label: "Google Antigravity",
      emitEvent: async (event) => {
        events.push(event);
      },
      syncToolMeta: (meta) => {
        const existing = metas.find((entry) => entry.toolCallId === meta.toolCallId);
        if (existing) {
          Object.assign(existing, meta);
          if (meta.isError === undefined) {
            delete existing.isError;
          }
        } else {
          metas.push(meta);
        }
      },
    });

    await projector.observeToolCall({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call_open",
      kind: "read",
      status: "in_progress",
      title: "File README.md",
      text: "File README.md",
    });
    await projector.reconcileRemaining({ cancelled: false, denied: false });

    const terminalTool = events.find(
      (event) => event.stream === "tool" && event.data.phase === "result",
    );
    expect(terminalTool?.data).toMatchObject({
      toolCallId: "call_open",
      name: "read",
      status: "unknown",
      isError: true,
      outcomeUnknown: true,
      output: "Google Antigravity did not report a terminal outcome for read.",
    });

    const terminalItem = events.find(
      (event) => event.stream === "item" && event.data.phase === "end",
    );
    expect(terminalItem?.data).toMatchObject({
      toolCallId: "call_open",
      name: "read",
      phase: "end",
      summary: "Outcome unknown",
    });
    expect(terminalItem?.data.status).toBeUndefined();
    expect(metas).toEqual([
      expect.objectContaining({
        toolCallId: "call_open",
        toolName: "read",
      }),
    ]);
    expect(metas[0]?.isError).toBeUndefined();
    expect(projector.getObservedTerminalCount()).toBe(0);

    const allTranscript = projector.buildTranscriptMessages({
      requestId: "req-unknown",
      model: { api: "openai-completions", provider: "acp-antigravity", modelId: "gemini-4-neon" },
    });
    expect(allTranscript).toHaveLength(2);
    expect(allTranscript[1]?.message).toMatchObject({
      role: "toolResult",
      toolCallId: "call_open",
      toolName: "read",
      isError: true,
      details: {
        status: "unknown",
        outcomeUnknown: true,
        reason: "missing_tool_result",
        openclawSyntheticMissingToolResult: true,
      },
      __openclaw: {
        toolOutput: {
          source: "execution",
          modelInput: "unverified",
          outcome: "unknown",
        },
      },
    });

    const observedOnly = projector.buildTranscriptMessages({
      requestId: "req-unknown",
      model: { api: "openai-completions", provider: "acp-antigravity", modelId: "gemini-4-neon" },
      onlyObservedTerminal: true,
    });
    expect(observedOnly).toEqual([]);
  });
});
