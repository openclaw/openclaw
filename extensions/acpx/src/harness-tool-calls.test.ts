import { describe, expect, it, vi } from "vitest";
import { createAcpToolCallProjection } from "./harness-tool-calls.js";

const ATTRIBUTION = {
  api: "openai-responses",
  provider: "acp-antigravity",
  modelId: "gemini-4-neon",
} as const;

const LOOPBACK_TOOL_TITLES = new Map<string, string>(
  ["exec", "read", "edit", "workboard_list"].flatMap((name) => [
    [`openclaw_${name}`, name],
    [`mcp_openclaw_${name}`, name],
  ]),
);

type ObserveEvent = Parameters<ReturnType<typeof createAcpToolCallProjection>["observe"]>[0];

function setup(openclawToolTitles = LOOPBACK_TOOL_TITLES) {
  const emit = vi.fn<Parameters<typeof createAcpToolCallProjection>[0]["emit"]>(async () => {});
  const projection = createAcpToolCallProjection({
    label: "Antigravity",
    emit,
    openclawToolTitles,
  });
  const observe = (toolCallId: string, overrides: Partial<ObserveEvent> = {}) =>
    projection.observe({
      type: "tool_call",
      toolCallId,
      kind: "execute",
      text: toolCallId,
      status: "completed",
      ...overrides,
    });
  const rows = () =>
    projection
      .transcript(ATTRIBUTION, "req")
      .map(({ message }) =>
        message.role === "assistant"
          ? { role: "assistant", content: message.content }
          : message.role === "toolResult"
            ? { role: "toolResult", toolCallId: message.toolCallId, toolName: message.toolName }
            : message,
      );
  return { emit, observe, projection, rows };
}

const pair = (id: string, name: string, args: Record<string, unknown>) => [
  { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
  { role: "toolResult", toolCallId: id, toolName: name },
];

describe("createAcpToolCallProjection", () => {
  it("keeps the failed final message and records its identical delivered retry", async () => {
    const { observe, projection } = setup(new Map([["openclaw_message", "message"]]));
    const args = { action: "send", final: true, message: "Done" };
    const call = { title: "openclaw_message", rawInput: args };
    await observe("first", { ...call, status: "failed", rawOutput: "Unavailable" });
    await observe("second", { ...call, status: "in_progress" });
    await observe("other", {
      ...call,
      rawInput: { ...args, message: "Done." },
      status: "in_progress",
    });
    await projection.settle({ toolName: "message", args, text: "Sent" });

    expect(projection.transcript(ATTRIBUTION, "req").map(({ message }) => message)).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "first" }] },
      {
        role: "toolResult",
        toolCallId: "first",
        isError: true,
        content: [{ text: "Unavailable" }],
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "second", name: "message", arguments: args }],
      },
      { role: "toolResult", toolCallId: "second", isError: false, content: [{ text: "Sent" }] },
    ]);
  });

  it("leaves indistinguishable final messages unknown rather than guessing which one delivered", async () => {
    const { emit, observe, projection } = setup(new Map([["openclaw_message", "message"]]));
    const args = { action: "send", final: true, message: "Done" };
    const receipt = { toolName: "message", args, text: "Sent" };
    const call = { title: "openclaw_message", rawInput: args, status: "in_progress" } as const;
    await observe("first", call);
    await observe("second", call);
    await observe("other", { ...call, rawInput: { ...args, message: "Done." } });
    for (const toolCallId of ["first", "second", "other"]) {
      await projection.observe(
        { type: "tool_call", toolCallId, status: "failed", text: "Cancelled" },
        receipt,
      );
    }
    await projection.settle(receipt);
    expect(projection.transcript(ATTRIBUTION, "req").map(({ message }) => message)).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "other" }] },
      { role: "toolResult", toolCallId: "other", isError: true },
    ]);
    expect(
      emit.mock.calls.filter(
        ([event]) => event.stream === "item" && event.data.summary === "Outcome unknown",
      ),
    ).toHaveLength(2);
  });

  it("unwraps OpenClaw MCP call_mcp_tool envelopes for live events and transcript rows", async () => {
    const { emit, observe, rows } = setup();

    await observe("call-exec", {
      title: "MCP Tool exec",
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "uname -a" } },
    });
    await observe("call-exec", {
      title: "MCP Tool exec",
      content: [{ type: "content", content: { type: "text", text: "Linux 6.8" } }],
    });
    await observe("call-read", {
      title: "MCP Tool read",
      rawInput: { ServerName: "openclaw", ToolName: "read", Arguments: { path: "/w/README.md" } },
      content: [{ type: "content", content: { type: "text", text: "# README" } }],
    });

    const events = emit.mock.calls.map(([event]) => event);
    const toolEvents = events.filter((event) => event.stream === "tool");
    expect(toolEvents.map((event) => event.data)).toEqual([
      expect.objectContaining({
        phase: "start",
        toolCallId: "call-exec",
        name: "exec",
        args: { command: "uname -a" },
      }),
      expect.objectContaining({
        phase: "result",
        toolCallId: "call-exec",
        name: "exec",
        args: { command: "uname -a" },
        isError: false,
      }),
      expect.objectContaining({
        phase: "start",
        toolCallId: "call-read",
        name: "read",
        args: { path: "/w/README.md" },
      }),
      expect.objectContaining({
        phase: "result",
        toolCallId: "call-read",
        name: "read",
        args: { path: "/w/README.md" },
        isError: false,
      }),
    ]);
    for (const event of toolEvents) {
      expect(event.data).not.toHaveProperty("meta");
    }

    expect(events.filter((event) => event.stream === "item").map((event) => event.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolCallId: "call-exec",
          name: "exec",
          title: "Exec",
          meta: "uname -a",
          commandBearing: true,
        }),
        expect.objectContaining({
          toolCallId: "call-read",
          name: "read",
          title: "Read",
          meta: "from /w/README.md",
          commandBearing: false,
        }),
      ]),
    );
    expect(rows()).toEqual([
      ...pair("call-exec", "exec", { command: "uname -a" }),
      ...pair("call-read", "read", { path: "/w/README.md" }),
    ]);
  });

  it("handles omitted and JSON-string Arguments in OpenClaw MCP envelopes", async () => {
    const { observe, rows } = setup();

    await observe("call-empty", {
      rawInput: { ServerName: "openclaw", ToolName: "workboard_list" },
    });
    await observe("call-json", {
      rawInput: {
        ServerName: "openclaw",
        ToolName: "edit",
        Arguments: JSON.stringify({ path: "/w/a.ts" }),
      },
    });

    expect(rows()).toEqual([
      ...pair("call-empty", "workboard_list", {}),
      ...pair("call-json", "edit", { path: "/w/a.ts" }),
    ]);
  });

  it("preserves non-openclaw MCP servers, malformed envelopes, unexposed tools, and native ACP calls", async () => {
    const { observe, rows } = setup(new Map([["mcp_openclaw_read", "read"]]));
    const cases: Array<[string, Partial<ObserveEvent>, string, Record<string, unknown>]> = [
      [
        "call-foreign",
        {
          title: "MCP Tool read",
          rawInput: { ServerName: "github", ToolName: "read", Arguments: { path: "README.md" } },
        },
        "execute",
        { ServerName: "github", ToolName: "read", Arguments: { path: "README.md" } },
      ],
      [
        "call-bad-args",
        {
          title: "MCP Tool read",
          rawInput: { ServerName: "openclaw", ToolName: "read", Arguments: "not-json" },
        },
        "execute",
        { ServerName: "openclaw", ToolName: "read", Arguments: "not-json" },
      ],
      [
        "call-native",
        { kind: "read", title: "File note.txt", rawInput: { Path: "/w/note.txt" } },
        "read",
        { Path: "/w/note.txt" },
      ],
      [
        "call-non-execute",
        {
          kind: "read",
          title: "Read wrapper",
          rawInput: { ServerName: "openclaw", ToolName: "read", Arguments: { path: "/w/x" } },
        },
        "read",
        { ServerName: "openclaw", ToolName: "read", Arguments: { path: "/w/x" } },
      ],
      [
        "call-unexposed",
        {
          title: "MCP Tool exec",
          rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "ls" } },
        },
        "execute",
        { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "ls" } },
      ],
    ];

    for (const [id, overrides] of cases) {
      await observe(id, overrides);
    }

    expect(rows()).toEqual(cases.flatMap(([id, , name, args]) => pair(id, name, args)));
  });

  it("unwraps eager mcp_openclaw_ titles and starts late-arriving envelopes once they resolve", async () => {
    const { emit, observe, rows } = setup();

    await observe("call-eager", { title: "mcp_openclaw_exec", status: "in_progress" });
    await observe("call-eager", {
      kind: undefined,
      rawInput: { command: "echo hi" },
      content: [{ type: "content", content: { type: "text", text: "hi" } }],
    });
    await observe("call-unknown-eager", { title: "mcp_openclaw_unknown", rawInput: { x: 1 } });
    await observe("call-late", {
      title: "MCP Tool exec",
      status: "in_progress",
      rawInput: { ServerName: "openclaw" },
    });
    await observe("call-late", {
      kind: undefined,
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "pwd" } },
    });
    await observe("call-late", {
      title: "MCP Tool exec",
      content: [{ type: "content", content: { type: "text", text: "/w" } }],
    });

    expect(
      emit.mock.calls
        .map(([event]) => event)
        .filter(
          (event) =>
            event.stream === "tool" &&
            event.data.toolCallId === "call-late" &&
            event.data.phase === "start",
        )
        .map((event) => [event.data.name, event.data.args]),
    ).toEqual([["exec", { command: "pwd" }]]);
    expect(rows()).toEqual([
      ...pair("call-eager", "exec", { command: "echo hi" }),
      ...pair("call-unknown-eager", "execute", { x: 1 }),
      ...pair("call-late", "exec", { command: "pwd" }),
    ]);
  });

  it("preserves lazy-wrapper recognition on sparse kind-less updates and ignores mismatched tool names", async () => {
    const { emit, observe, rows } = setup();

    await observe("call-sparse-exec", {
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec" },
    });
    await observe("call-sparse-exec", {
      kind: undefined,
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "pwd" } },
    });
    await observe("call-sparse-exec", {
      kind: undefined,
      content: [{ type: "content", content: { type: "text", text: "/w" } }],
    });

    await observe("call-sparse-read", {
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "read" },
    });
    await observe("call-sparse-read", {
      kind: undefined,
      status: "in_progress",
      rawInput: {
        ServerName: "openclaw",
        ToolName: "read",
        Arguments: JSON.stringify({ path: "/w/sparse.txt" }),
      },
    });
    await observe("call-sparse-read", {
      kind: undefined,
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });

    await observe("call-mismatch", {
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec" },
    });
    await observe("call-mismatch", {
      kind: undefined,
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "read", Arguments: { path: "/w/x" } },
    });
    await observe("call-mismatch", { kind: undefined });

    expect(
      emit.mock.calls
        .map(([event]) => event)
        .filter(
          (event) =>
            event.stream === "tool" &&
            event.data.toolCallId === "call-sparse-exec" &&
            event.data.phase === "start",
        )
        .map((event) => [event.data.name, event.data.args]),
    ).toEqual([["exec", { command: "pwd" }]]);
    expect(rows()).toEqual([
      ...pair("call-sparse-exec", "exec", { command: "pwd" }),
      ...pair("call-sparse-read", "read", { path: "/w/sparse.txt" }),
      ...pair("call-mismatch", "exec", {}),
    ]);
  });
  it("starts resolved calls with explicit empty arguments and keeps unresolved envelopes pending", async () => {
    const { emit, observe, rows } = setup();
    const starts = () =>
      emit.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "tool" && event.data.phase === "start")
        .map((event) => [event.data.toolCallId, event.data.name, event.data.args]);

    await observe("call-explicit-empty", {
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "workboard_list", Arguments: {} },
    });
    expect(starts()).toEqual([["call-explicit-empty", "workboard_list", {}]]);

    await observe("call-pending", { status: "in_progress", rawInput: { ServerName: "openclaw" } });
    await observe("call-pending", { kind: undefined, status: "in_progress" });
    expect(starts()).toHaveLength(1);
    await observe("call-pending", {
      kind: undefined,
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "pwd" } },
    });
    expect(starts()).toEqual([
      ["call-explicit-empty", "workboard_list", {}],
      ["call-pending", "exec", { command: "pwd" }],
    ]);

    await observe("call-explicit-empty");
    await observe("call-pending", { kind: undefined });
    expect(rows()).toEqual([
      ...pair("call-explicit-empty", "workboard_list", {}),
      ...pair("call-pending", "exec", { command: "pwd" }),
    ]);
  });
  it("starts envelopes for unexposed tools immediately with the generic projection", async () => {
    const { emit, observe } = setup(new Map([["openclaw_read", "read"]]));

    await observe("call-unexposed-live", {
      status: "in_progress",
      rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "ls" } },
    });

    expect(
      emit.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "tool" && event.data.phase === "start")
        .map((event) => [event.data.name, event.data.args]),
    ).toEqual([
      ["execute", { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "ls" } }],
    ]);
  });
});
