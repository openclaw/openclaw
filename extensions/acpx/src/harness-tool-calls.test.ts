import assert from "node:assert/strict";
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

function setup(openclawToolTitles = LOOPBACK_TOOL_TITLES, isPromptStopped?: () => boolean) {
  const emit = vi.fn<Parameters<typeof createAcpToolCallProjection>[0]["emit"]>(async () => {});
  const save = vi.fn<Parameters<typeof createAcpToolCallProjection>[0]["save"]>(async () => {});
  const projection = createAcpToolCallProjection({
    label: "Antigravity",
    emit,
    save,
    attribution: ATTRIBUTION,
    requestId: "req",
    isPromptStopped,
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
    save.mock.calls
      .flatMap(([messages]) => messages)
      .map((message) =>
        message.role === "assistant"
          ? { role: "assistant", content: message.content }
          : message.role === "toolResult"
            ? { role: "toolResult", toolCallId: message.toolCallId, toolName: message.toolName }
            : message,
      );
  return { emit, observe, projection, rows, save };
}

const pair = (id: string, name: string, args: Record<string, unknown>) => [
  { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
  { role: "toolResult", toolCallId: id, toolName: name },
];

describe("createAcpToolCallProjection", () => {
  describe("with a final reply the host delivered", () => {
    const args = { action: "send", final: true, message: "Done" };
    const sending = { title: "openclaw_message", rawInput: args, status: "in_progress" } as const;
    const silent = { ...sending, rawInput: undefined };
    const unmapped = { ...sending, title: "mcp__openclaw__message", kind: "other" } as const;
    const dispatched = {
      ...sending,
      title: "openclaw_dispatch_action",
      rawInput: { id: "message", args },
    };
    const failed = { status: "failed", rawOutput: "Cancelled" } as const;
    const completed = { status: "completed", rawOutput: "Sent" } as const;
    type Step = "deliver" | "stop" | readonly [id: string, event: Partial<ObserveEvent>];

    const run = async (steps: readonly Step[], saveReply?: () => Promise<void>) => {
      let stopped = false;
      const { emit, observe, projection, save } = setup(
        new Map([
          ["openclaw_message", "message"],
          ["openclaw_dispatch_action", "dispatch_action"],
        ]),
        () => stopped,
      );
      for (const step of steps) {
        if (step === "stop") {
          stopped = true;
        } else if (step === "deliver") {
          await projection
            .saveReply({ name: "message", args, text: "Sent" }, saveReply ?? save)
            .catch(() => {});
        } else {
          await observe(...step);
        }
      }
      await projection.settle();
      const rows = save.mock.calls.map(([[call, result]]) => {
        assert(call?.role === "assistant" && call.content[0]?.type === "toolCall");
        assert(result?.role === "toolResult" && result.toolCallId === call.content[0].id);
        const { id, arguments: sent } = call.content[0];
        return [
          steps.some(([step]) => step === id) ? id : "host",
          sent,
          result.isError ? "failed" : "delivered",
        ];
      });
      return { emit, rows };
    };
    const host = ["host", args, "delivered"];

    it.each<{ agent: string; steps: Step[]; rows: unknown[] }>([
      { agent: "never reports the call", steps: ["deliver", "stop"], rows: [host] },
      {
        agent: "reports nothing after the start",
        steps: [["a", sending], "deliver", "stop"],
        rows: [host],
      },
      {
        agent: "reports the call as cancelled",
        steps: [["a", sending], "deliver", "stop", ["a", failed]],
        rows: [host],
      },
      {
        agent: "reports the call only after the delivery",
        steps: ["deliver", ["a", sending], "stop", ["a", failed]],
        rows: [host],
      },
      {
        agent: "reports success after the delivery",
        steps: [["a", sending], "deliver", ["a", completed]],
        rows: [host],
      },
      {
        agent: "reports a suppressed first call as completed and then retries",
        steps: [
          ["a", sending],
          ["a", { ...completed, rawOutput: "Suppressed" }],
          ["b", sending],
          "deliver",
          "stop",
          ["b", failed],
        ],
        rows: [["a", args, "delivered"], host],
      },
      {
        agent: "reported a failure before the delivery",
        steps: [["a", sending], ["a", failed], "deliver", "stop"],
        rows: [["a", args, "failed"], host],
      },
      {
        agent: "reports its own failure before the cancel",
        steps: [["a", sending], "deliver", ["a", failed], "stop"],
        rows: [host, ["a", args, "failed"]],
      },
      {
        agent: "never sent the arguments and reports the host's receipt",
        steps: [["a", silent], "deliver", ["a", completed]],
        rows: [host],
      },
      {
        agent: "never sent the arguments and reports a failure",
        steps: [["a", silent], "deliver", "stop", ["a", failed]],
        rows: [host, ["a", {}, "failed"]],
      },
      {
        agent: "sends the arguments late under a title of its own",
        steps: [["a", { ...unmapped, rawInput: {} }], ["a", unmapped], "deliver", ["a", completed]],
        rows: [host],
      },
      {
        agent: "sends the reply through Tool Search",
        steps: [["a", dispatched], "deliver", ["a", completed]],
        rows: [host],
      },
      {
        agent: "calls other tools with the same arguments or receipt",
        steps: [
          "deliver",
          ["a", { ...completed, title: "message", kind: "other", rawInput: args }],
          ["b", { ...dispatched, ...completed, rawInput: { id: "openclaw:core:other", args } }],
          ["c", { ...completed, title: "mcp__openclaw__other", kind: "other" }],
        ],
        rows: [
          host,
          ["a", args, "delivered"],
          ["b", { id: "openclaw:core:other", args }, "delivered"],
          ["c", {}, "delivered"],
        ],
      },
      {
        agent: "has another message without arguments open",
        steps: [["b", silent], "deliver", ["b", { ...completed, rawOutput: "Other receipt" }]],
        rows: [host, ["b", {}, "delivered"]],
      },
      {
        agent: "had the same receipt for an earlier message without arguments",
        steps: [["b", silent], ["b", completed], "deliver", "stop"],
        rows: [["b", {}, "delivered"], host],
      },
      {
        agent: "has another message open",
        steps: [
          ["b", { ...sending, rawInput: { ...args, message: "Done." } }],
          "deliver",
          "stop",
          ["b", failed],
        ],
        rows: [host, ["b", { ...args, message: "Done." }, "failed"]],
      },
      {
        agent: "retries a failed call that then arrives late",
        steps: [["a", sending], ["a", failed], "deliver", ["b", sending], "stop", ["b", failed]],
        rows: [["a", args, "failed"], host],
      },
      {
        agent: "reports one of two identical calls as failed and the other as sent",
        steps: [["a", sending], ["b", sending], "deliver", "stop", ["a", failed], ["b", completed]],
        rows: [host, ["a", args, "failed"]],
      },
      {
        agent: "reports two identical calls as failed",
        steps: [["a", sending], ["b", sending], "deliver", "stop", ["a", failed], ["b", failed]],
        rows: [host, ["b", args, "failed"]],
      },
      {
        agent: "reports two identical calls as sent",
        steps: [["a", sending], ["b", sending], "deliver", ["a", completed], ["b", completed]],
        rows: [host, ["b", args, "delivered"]],
      },
    ])("saves the delivery once when the agent $agent", async ({ steps, rows }) => {
      expect((await run(steps)).rows).toEqual(rows);
    });

    it("closes every live tool as the agent left it when the delivery cannot be saved", async () => {
      const { emit } = await run([["a", sending], ["b", silent], "deliver"], () =>
        Promise.reject(new Error("disk failure")),
      );
      const phases = emit.mock.calls.flatMap(([{ stream, data }]) =>
        stream === "tool" ? [[data.toolCallId, data.phase]] : [],
      );
      expect(phases).toEqual([
        ["a", "start"],
        ["a", "result"],
        ["b", "start"],
        ["b", "result"],
      ]);
    });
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
