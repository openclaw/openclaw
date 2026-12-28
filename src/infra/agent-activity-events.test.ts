import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import { makeMissingToolResult } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { capToolResultForPersistence } from "../agents/session-tool-result-guard.payload.js";
import {
  createNestedToolActivity,
  isNestedToolActivityResultOmitted,
} from "../sessions/nested-tool-activity.js";
import {
  emitAgentActivityEvent,
  projectAgentHistoryActivity,
  projectAgentToolActivity,
} from "./agent-activity-events.js";
import {
  type AgentApprovalEventData,
  type AgentEventPayload,
  onAgentEvent,
  resetAgentEventsForTest,
} from "./agent-events.js";

type HistoryMessage = { messageId: string; message: unknown };

function nestedEntry(
  messageId: string,
  overrides: Partial<Parameters<typeof createNestedToolActivity>[0]>,
) {
  return {
    messageId,
    message: createNestedToolActivity({
      runId: "run",
      scopeId: "scope",
      afterEntryId: "wrapper",
      startOrder: 1,
      toolCallId: messageId,
      toolName: "read",
      input: {},
      result: { content: [] },
      isError: false,
      startedAt: 1,
      timestamp: 2,
      ...overrides,
    }),
  };
}

function call(messageId: string, id: string | undefined, metadata = {}, name = "exec", args = {}) {
  return {
    messageId,
    message: {
      role: "assistant",
      ...metadata,
      content: [{ type: "toolCall", id, name, arguments: args }],
    },
  };
}

function toolResult<T extends string | undefined>(toolCallId: T, toolName = "exec", metadata = {}) {
  return { role: "toolResult", toolCallId, toolName, isError: false, ...metadata };
}

function resultEntry(messageId: string, toolCallId: string | undefined, metadata = {}) {
  return { messageId, message: toolResult(toolCallId, "exec", metadata) };
}

test("forwards activity data with sequencing and optional session context", () => {
  type ItemData = Extract<Parameters<typeof emitAgentActivityEvent>[0], { stream: "item" }>["data"];
  expectTypeOf<AgentApprovalEventData>().not.toMatchTypeOf<ItemData>();

  const context = { runId: "run-1", sessionKey: "session-1" };
  const item = { itemId: "item-1", title: "Read", toolCallId: "tool-1" };
  const inputs: Parameters<typeof emitAgentActivityEvent>[0][] = [
    {
      ...context,
      stream: "item",
      data: { ...item, phase: "start", kind: "tool", status: "running" },
    },
    {
      ...context,
      sessionKey: "",
      stream: "patch",
      data: {
        ...item,
        phase: "end",
        added: ["new.ts"],
        modified: [],
        deleted: [],
        summary: "Added new.ts",
      },
    },
  ];
  resetAgentEventsForTest();
  onTestFinished(() => resetAgentEventsForTest());
  const events: AgentEventPayload[] = [];
  onTestFinished(onAgentEvent((event) => events.push(event)));
  for (const input of inputs) {
    emitAgentActivityEvent(input);
  }
  expect(
    events.map(({ runId, seq, stream, sessionKey }) => [runId, seq, stream, sessionKey]),
  ).toEqual([
    ["run-1", 1, "item", "session-1"],
    ["run-1", 2, "patch", undefined],
  ]);
  expect(events.map((event) => event.data)).toEqual(inputs.map((input) => input.data));
  expect(events[0]?.data).toBe(inputs[0]?.data);
});

test("projects Tool Search names for live and history activity without changing outcomes or pairing", () => {
  const args = { id: "openclaw:core:exec", args: { command: "check-release" } };
  const tool = { toolCallId: "release-check", name: "tool_call", args };
  expect(projectAgentToolActivity({ ...tool, phase: "start" })).toMatchObject({
    name: "exec",
    toolCallId: tool.toolCallId,
    status: "running",
    commandBearing: true,
  });
  const result = toolResult(tool.toolCallId, tool.name, {
    details: { status: "completed", exitCode: 2 },
  });
  expect(
    projectAgentToolActivity({ ...tool, phase: "result", result, isError: false }),
  ).toMatchObject({ name: "exec", status: "completed" });

  const skipped = {
    ...result,
    details: { status: "skipped", deniedReason: "steering" },
    isError: true,
  };
  const history = projectAgentHistoryActivity([
    call("call", tool.toolCallId, {}, tool.name, args),
    { messageId: "result", message: skipped },
  ]);
  expect(history.map(({ messageId }) => messageId)).toEqual(["call", "result"]);
  for (const entry of history) {
    expect(entry.items).toMatchObject([
      {
        name: "exec",
        title: "Exec",
        toolCallId: tool.toolCallId,
        status: "skipped",
        commandBearing: true,
      },
    ]);
    expect(entry.items[0]?.meta).toBe("check-release");
  }
});

test("keeps unresolved flat dispatches neutral before and after a selector rejection", () => {
  const args = { id: "openclaw:core:exec", toolId: "openclaw:core:read", command: "check draft" };
  const name = "dispatch_action";
  const tool = { name, toolCallId: "check", args };
  const result = { details: { status: "error", tool: name, error: "Ambiguous tool selectors" } };
  const start = call("request", "check", {}, name, args);
  const receipt = { messageId: "result", message: toolResult("check", name, result) };
  const expected = { name, commandBearing: false };
  expect(projectAgentToolActivity({ ...tool, phase: "start" })).toMatchObject(expected);
  expect(
    projectAgentToolActivity({ ...tool, phase: "result", result, isError: true }),
  ).toMatchObject({
    ...expected,
    status: "failed",
  });
  expect(projectAgentHistoryActivity([start])[0]?.items).toMatchObject([expected]);
  expect(projectAgentHistoryActivity([start, receipt])[1]?.items).toMatchObject([
    { ...expected, status: "failed" },
  ]);
});

test("presents a policy-gated nested command as blocked without changing its error flag", () => {
  const result = { content: [], details: { gated: true } };
  const child = nestedEntry("step", {
    toolName: "exec",
    input: { command: "check draft" },
    result,
  });
  expect(projectAgentHistoryActivity([child])[0]?.items).toMatchObject([
    { toolCallId: "step", status: "blocked" },
  ]);
  expect(child.message.details.isError).toBe(false);
});

test("keeps the matched command outcome on saved dispatchers without duplicating a visible child", () => {
  const parent = "dispatch";
  const name = "dispatch_action";
  const run = { __openclaw: { runId: "run" } };
  const target = { id: "openclaw:core:exec", name: "exec", source: "openclaw" };
  const command = { command: "check draft" };
  const args = { id: target.id, args: command };
  const result = { details: { status: "completed", exitCode: 2, exitReason: "exit" } };
  const start = call("wrapper", parent, run, name, args);
  const receipt = {
    messageId: "receipt",
    message: toolResult(parent, name, { ...run, details: { tool: target, result } }),
  };
  const saved = projectAgentHistoryActivity([start, receipt]);
  const failed = { toolCallId: parent, name: "exec", status: "failed", meta: command.command };
  expect(saved.map((entry) => entry.items)).toMatchObject([[failed], [failed]]);
  const padded = call("padded", parent, run, name, { ...args, id: " openclaw:core:exec " });
  expect(projectAgentHistoryActivity([padded, receipt])[1]?.items).toMatchObject([failed]);
  for (const input of [
    { id: target.id, input: command },
    { id: target.id, ...command },
    { id: target.id, "args.command": command.command },
    { id: target.id, args: command, "args.command": "other" },
    { id: "draft-report", toolId: target.id, ...command },
    { id: "draft-report", name: target.name, args: {}, "args.command": command.command },
    { toolId: target.id, args: command },
    { name: target.id, input: command },
  ]) {
    const invocation = call("wrapper", parent, run, name, input);
    expect(projectAgentHistoryActivity([invocation, receipt])[1]?.items).toMatchObject([failed]);
  }
  const child = nestedEntry("child", {
    parentToolCallId: parent,
    toolName: "exec",
    input: command,
    result: { ...result, content: [] },
  });
  const separate = projectAgentHistoryActivity([start, child, receipt]);
  expect(separate.flatMap((entry) => entry.items)).toMatchObject([
    { toolCallId: "child", name: "exec", status: "failed" },
  ]);
  const unrelated = call("other", parent, run, name, { ...args, id: "mcp:tracker:exec" });
  expect(projectAgentHistoryActivity([unrelated, receipt])[1]?.items).toMatchObject([
    { toolCallId: parent, status: "completed" },
  ]);
});

test.each([
  { details: { status: "approval-pending" }, status: "blocked" },
  { details: { status: "approval-unavailable" }, status: "blocked" },
  { details: { status: "skipped", deniedReason: "steering" }, status: "skipped" },
  { details: { status: "skipped", deniedReason: "other" }, status: "blocked" },
])("keeps $details on a linked dispatch with or without its start", ({ details, status }) => {
  const name = "dispatch_action";
  const target = { id: "openclaw:core:exec", name: "exec", source: "openclaw" };
  const args = { id: target.id, args: { command: "check report" } };
  const start = call("start", "command", {}, name, args);
  const output = "draft".repeat(4_000);
  const message = {
    role: "toolResult" as const,
    toolName: name,
    toolCallId: "command",
    timestamp: 10,
    isError: details.status === "approval-unavailable",
    content: [{ type: "text" as const, text: "draft" }],
    details: { tool: target, result: { details: { ...details, output } } },
  };
  const compact = capToolResultForPersistence(message, 2_000);
  expect(JSON.stringify(compact)).not.toContain(output);
  const other = call("other", "command", {}, name, { ...args, id: "mcp:tracker:exec" });
  const expected = { toolCallId: "command", name: "exec", status };
  for (const saved of [message, compact]) {
    const receipt = { messageId: "receipt", message: saved };
    expect(projectAgentHistoryActivity([receipt])[0]?.items).toMatchObject([expected]);
    const paired = projectAgentHistoryActivity([start, receipt]);
    expect(paired.map((row) => row.items)).toMatchObject([
      [{ ...expected, meta: "check report" }],
      [{ ...expected, meta: "check report" }],
    ]);
    expect(projectAgentHistoryActivity([other, receipt])[1]?.items).toMatchObject([
      { toolCallId: "command", status: message.isError ? "failed" : "completed" },
    ]);
  }
});

test("keeps the command outcome but not oversized output on cold history and quiet polls", () => {
  const output = "draft".repeat(7_000);
  for (const [name, exitCode, exitReason, status] of [
    ["exec", 2, "exit", "failed"],
    ["exec", 0, "exit", "completed"],
    ["exec", 2, "manual-cancel", "completed"],
    ["process", 2, "exit", "failed"],
    ["process", 0, "exit", undefined],
  ] as const) {
    const child = nestedEntry("child", {
      toolName: name,
      parentToolCallId: "outer",
      input: name === "process" ? { action: "poll" } : { command: "check draft" },
      result: {
        content: [],
        details: { status: "completed", exitCode, exitReason, aggregated: output },
      },
    });
    expect(isNestedToolActivityResultOmitted(child.message)).toBe(true);
    expect(child.message.details.isError).toBe(false);
    expect(JSON.stringify(child.message)).not.toContain(output);
    const items = projectAgentHistoryActivity([child])[0]?.items;
    expect(items).toMatchObject(status ? [{ toolCallId: "child", name, status }] : []);
  }
});

test("recognizes a saved core command on a result-only page without guessing from a tool name", () => {
  const receipt = (id: string, source: string) => ({
    messageId: "result",
    message: toolResult("outer", "dispatch_action", {
      details: {
        tool: { id, source, name: "exec" },
        result: { details: { status: "completed", exitCode: 2, exitReason: "exit" } },
      },
    }),
  });
  const core = receipt("openclaw:core:exec", "openclaw");
  expect(projectAgentHistoryActivity([core])[0]?.items).toMatchObject([
    { toolCallId: "outer", name: "exec", title: "Exec", status: "failed" },
  ]);
  expect(projectAgentHistoryActivity([receipt("mcp:tracker:exec", "mcp")])[0]?.items).toMatchObject(
    [{ toolCallId: "outer", status: "completed" }],
  );
});

test("projects the identity of a saved catalog result even without its invocation", () => {
  for (const tool of [
    { id: "openclaw:core:read", source: "openclaw", name: "read" },
    { id: "mcp:tracker:exec", source: "mcp", name: "exec" },
  ]) {
    const message = toolResult("dispatcher", "dispatch_action", {
      details: { tool, result: { details: { status: "completed", exitCode: 2 } } },
    });
    const entries = projectAgentHistoryActivity([{ messageId: "result", message }]);
    expect(entries[0]?.items).toMatchObject([{ name: tool.name, status: "completed" }]);
    const output = "draft".repeat(4_000);
    const compact = capToolResultForPersistence(
      {
        role: "toolResult",
        toolCallId: "dispatcher",
        toolName: "dispatch_action",
        timestamp: 1,
        content: [{ type: "text", text: "ready" }],
        isError: false,
        details: {
          tool: { ...tool, description: output },
          result: {
            content: [{ type: "text", text: output }],
            details: { status: "completed", exitCode: 2 },
          },
        },
      },
      2_000,
    );
    expect(compact).toMatchObject({ details: { tool, persistedDetailsTruncated: true } });
    expect(compact).not.toHaveProperty("details.result");
    expect(JSON.stringify(compact)).not.toContain(output);
    const restored = projectAgentHistoryActivity([{ messageId: "page", message: compact }]);
    expect(restored[0]?.items).toMatchObject([{ name: tool.name, status: "completed" }]);
  }
});

test("keeps successful polls quiet and failed command names intact on compact result-only pages", () => {
  const aggregated = "line".repeat(9_000);
  for (const [name, status, code, expected] of [
    ["process", "running", undefined, undefined],
    ["process", "completed", 0, undefined],
    ["process", "completed", 2, "failed"],
    ["exec", "failed", 127, "failed"],
    ["bash", "failed", undefined, "failed"],
  ] as const) {
    const message = {
      role: "toolResult" as const,
      toolName: "dispatch_action",
      toolCallId: "outer",
      timestamp: 10,
      isError: status === "failed",
      content: [{ type: "text" as const, text: "draft" }],
      details: {
        tool: { id: "openclaw:core:" + name, source: "openclaw", name },
        ...(status === "failed" ? { status } : {}),
        result: { details: { sessionId: "job", status, aggregated, exitCode: code } },
      },
    };
    const compact = capToolResultForPersistence(message, 2_000);
    expect(JSON.stringify(compact)).not.toContain(aggregated);
    for (const receipt of [message, compact]) {
      const items = projectAgentHistoryActivity([{ messageId: "receipt", message: receipt }])[0]
        ?.items;
      expect(items).toMatchObject(
        expected ? [{ name, status: expected, toolCallId: "outer" }] : [],
      );
    }
  }
});

test("keeps an oversized dispatcher's process log visible on a result-only page", () => {
  const output = "line".repeat(9_000);
  const message = {
    role: "toolResult" as const,
    toolName: "dispatch_action",
    toolCallId: "outer",
    timestamp: 10,
    isError: false,
    content: [{ type: "text" as const, text: "log tail" }],
    details: {
      tool: { id: "openclaw:core:process", source: "openclaw", name: "process" },
      result: { details: { status: "running", sessionId: "job", output, totalLines: 9_000 } },
    },
  };
  const compact = capToolResultForPersistence(message, 2_000);
  expect(JSON.stringify(compact)).not.toContain(output);
  for (const receipt of [message, compact]) {
    const items = projectAgentHistoryActivity([{ messageId: "result", message: receipt }])[0]
      ?.items;
    expect(items).toMatchObject([{ name: "process", status: "completed", toolCallId: "outer" }]);
  }
});

test("derives historical Tool Search metadata from the executed inner input", () => {
  const projected = projectAgentHistoryActivity([
    nestedEntry("child", {
      toolCallId: "search-read",
      toolName: "tool_call",
      input: { id: "read", args: { path: "notes/release.md" } },
    }),
  ]);
  expect(projected[0]?.items).toMatchObject([{ name: "read", toolCallId: "search-read" }]);
  expect(projected[0]?.items[0]?.meta).toContain("release.md");
});

test.each([
  { details: { status: "skipped", deniedReason: "steering" }, status: "skipped" },
  { details: { status: "skipped", deniedReason: "other" }, status: "blocked" },
  { details: { status: "approval-pending" }, status: "blocked" },
  { details: { status: "approval-unavailable" }, status: "blocked" },
  { details: { status: "blocked" }, status: "blocked" },
  { details: { status: "error" }, status: "failed" },
])("preserves $details as $status in live and history activity", ({ details, status }) => {
  const result = toolResult("read-context", "read", { details, isError: true });
  const live = projectAgentToolActivity({
    toolCallId: result.toolCallId,
    name: result.toolName,
    phase: "result",
    result,
    isError: true,
  });
  const history = projectAgentHistoryActivity([{ messageId: "result", message: result }]);
  expect(live.status).toBe(status);
  expect(history[0]?.items).toMatchObject([{ status }]);
});

test.each([
  { outcome: "completed", hidden: true },
  { outcome: "failed", hidden: false },
  { outcome: "execution-failed", hidden: false },
  { outcome: "blocked", hidden: false },
  { outcome: "missing", hidden: false },
  { outcome: "unlinked", hidden: false },
  { outcome: "other-run", hidden: false },
  { outcome: "no-run", hidden: false },
  { outcome: "duplicate", hidden: false },
  { outcome: "result-only", hidden: true },
  { outcome: "no-call-id", hidden: false },
])("keeps recorded child failures with a $outcome wrapper", ({ outcome, hidden }) => {
  const runId = outcome === "other-run" ? "other" : outcome === "no-run" ? undefined : "run";
  const wrapper = call("wrapper", outcome === "no-call-id" ? undefined : "outer", {
    __openclaw: { runId },
  });
  const messages: HistoryMessage[] = outcome === "result-only" ? [] : [wrapper];
  if (outcome === "duplicate") {
    messages.push({ ...wrapper, messageId: "duplicate-wrapper" });
  }
  messages.push(
    nestedEntry("child", {
      ...(outcome === "unlinked" ? {} : { parentToolCallId: "outer" }),
      isError: true,
    }),
  );
  if (outcome !== "missing") {
    messages.push(
      resultEntry("wrapper-result", outcome === "no-call-id" ? undefined : "outer", {
        __openclaw: { runId },
        isError: outcome === "failed",
        ...(outcome === "blocked" ? { details: { status: "approval-pending" } } : {}),
        ...(outcome === "execution-failed" ? { details: { status: "failed" } } : {}),
      }),
    );
  }
  const projected = projectAgentHistoryActivity(messages);
  expect(projected.find((entry) => entry.messageId === "child")?.items).toMatchObject([
    { toolCallId: "child", status: "failed" },
  ]);
  const outer = projected.find(
    (entry) => entry.messageId === (outcome === "result-only" ? "wrapper-result" : "wrapper"),
  )?.items;
  expect(outer).toMatchObject(hidden ? [] : [{ name: "exec" }]);
  if (outcome === "execution-failed") {
    expect(outer).toMatchObject([{ status: "failed" }]);
  }
});

test("keeps a completed step countable when its only child is routine progress", () => {
  const projected = projectAgentHistoryActivity([
    call("step", "step", { runId: "run" }, "exec", {
      title: "Check the release checklist",
      code: "await tools.progress_card({});",
    }),
    nestedEntry("progress", {
      afterEntryId: "step",
      parentToolCallId: "step",
      toolName: "progress_card",
      input: { action: "update", title: "Release checklist" },
    }),
    resultEntry("result", "step", { runId: "run" }),
  ]);
  expect(projected.find((entry) => entry.messageId === "step")?.items).toMatchObject([
    { toolCallId: "step", name: "exec", status: "completed" },
  ]);
  expect(projected.find((entry) => entry.messageId === "progress")?.items).toEqual([]);
});

test.each([
  {
    nested: [
      ["inner", "exec", "outer"],
      ["plan", "progress_card", "inner"],
    ] as const,
    counted: "inner",
  },
  {
    nested: [
      ["plan", "progress_card", "outer"],
      ["read", "read", "plan"],
    ] as const,
    counted: "read",
  },
])("counts only $counted through nested hidden progress", ({ nested, counted }) => {
  const projected = projectAgentHistoryActivity([
    call("outer", "outer", { __openclaw: { runId: "run" } }),
    ...nested.map(([id, name, parent], index) =>
      nestedEntry(id, {
        afterEntryId: "outer-call",
        startOrder: index + 1,
        parentToolCallId: parent,
        toolName: name,
      }),
    ),
    resultEntry("outer-result", "outer", { __openclaw: { runId: "run" } }),
  ]);
  expect(
    projected.flatMap((entry) => entry.items.map((item) => [entry.messageId, item.toolCallId])),
  ).toEqual([[counted, counted]]);
});

test.each([true, false])("does not expose a child assignment in progress (named: %s)", (named) => {
  const tool = {
    toolCallId: "spawn-worker",
    name: "sessions_spawn",
    args: {
      ...(named ? { label: "Maple", taskName: "verify-release" } : {}),
      task: "PRIVATE_CHILD_ASSIGNMENT: inspect an internal document and report its contents",
    },
  };
  const item = projectAgentToolActivity({ ...tool, phase: "start" });
  const result = {
    details: { childSessionKey: "agent:demo:subagent:00000000-0000-4000-8000-000000002633" },
  };
  const ended = projectAgentToolActivity({ ...tool, phase: "result", result, isError: false });
  expect(ended.meta).toBe(named ? "Maple …2633" : "…2633");
  expect(result.details.childSessionKey).toContain("00000000-0000-4000-8000-000000002633");
  expect(JSON.stringify(ended)).not.toContain("PRIVATE_CHILD_ASSIGNMENT");
  if (named) {
    expect(`${item.title} ${item.meta ?? ""}`).toContain("Maple");
  }
  expect(JSON.stringify(item)).not.toContain("PRIVATE_CHILD_ASSIGNMENT");
});
test("pairs results in user rows with earlier calls until the user writes again", () => {
  const row = (messageId: string, role: string, ...content: unknown[]) => ({
    messageId,
    message: { role, content },
  });
  const use = (id: string) => ({ type: "tool_use", id, name: "exec", input: {} });
  const answer = (id: string) => ({
    type: "tool_result",
    tool_use_id: id,
    content: "ok",
    is_error: false,
  });
  const projected = projectAgentHistoryActivity([
    row("call-a", "assistant", use("a")),
    row("call-b", "assistant", use("b")),
    row("result-b", "user", answer("b")),
    row("result-a", "user", answer("a")),
    row("call-c", "assistant", use("c")),
    row("typed", "user", { type: "text", text: "next" }),
    row("late-c", "user", answer("c")),
  ]);
  const items = Object.fromEntries(projected.map((entry) => [entry.messageId, entry.items]));
  expect(items["call-a"]).toMatchObject([{ toolCallId: "a", status: "completed" }]);
  expect(items["call-b"]).toMatchObject([{ toolCallId: "b", status: "completed" }]);
  expect(items["call-c"]).toMatchObject([{ toolCallId: "c", unpairedCall: true }]);
});

test("marks only unpaired history calls as provisional, including terminal unknown outcomes", () => {
  const unpaired = call("call", "command");
  const missing = projectAgentHistoryActivity([unpaired])[0]?.items[0];
  expect(missing).toMatchObject({ phase: "end", unpairedCall: true });
  expect(missing).not.toHaveProperty("summary");
  expect(missing?.status).toBeUndefined();
  const repaired = projectAgentHistoryActivity([
    unpaired,
    {
      messageId: "repair",
      message: makeMissingToolResult({ toolCallId: "command", toolName: "exec", text: "aborted" }),
    },
  ]);
  expect(repaired.map(({ messageId }) => messageId)).toEqual(["call", "repair"]);
  for (const entry of repaired) {
    expect(entry.items[0]).toMatchObject({ unpairedCall: true });
    expect(entry.items[0]?.status).toBeUndefined();
  }
  const result = resultEntry("result", "command", {
    details: {
      status: "completed",
      exitCode: 143,
      persistedDetailsTruncated: true,
      originalDetailKeys: ["exitReason"],
    },
  });
  const terminal = projectAgentHistoryActivity([unpaired, result]);
  expect(terminal.map(({ messageId }) => messageId)).toEqual(["call", "result"]);
  for (const entry of terminal) {
    expect(entry.items[0]).toMatchObject({ phase: "end", summary: "Outcome unknown" });
    expect(entry.items[0]?.status).toBeUndefined();
    expect(entry.items[0]).not.toHaveProperty("unpairedCall");
  }
});
