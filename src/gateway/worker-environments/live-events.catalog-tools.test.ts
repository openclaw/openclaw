import { expect, it, vi } from "vitest";
import { live, tool, useWorkerLiveReceiver, type WireEvent } from "./live-events.test-support.js";
import * as workerRunOwner from "./worker-turn-run-owner.js";

const receiver = useWorkerLiveReceiver("catalog");
const ack = async (seq: number, event: WireEvent) => {
  await expect(receiver.apply(live(seq, event))).resolves.toEqual({
    ok: true,
    result: { ackedSeq: seq },
  });
};

it("keeps the catalog tool calls a dispatching call displays out of chat and names them for the run owner", async () => {
  const record = vi.fn();
  const owner = vi.spyOn(workerRunOwner, "captureWorkerTurnLiveEventOwner").mockReturnValue({
    beginApprovalWait: () => undefined,
    record,
    isCancelled: () => false,
    isCancelledFinishing: () => false,
  });
  const result = { content: [{ type: "text", text: "ok" }] };
  const calls = [
    {
      dispatcher: { name: "dispatch_action", toolCallId: "call-1|fc-1" },
      args: { id: "subagents", args: { action: "list" } },
      target: { name: "subagents", toolCallId: "tool_call:call-1_fc-1:subagents:1" },
    },
    {
      dispatcher: { name: "dispatch_action", toolCallId: "call-2|fc-2" },
      args: { id: "mcp:tracker:GetIssue", args: { key: "A-1" } },
      target: { name: "GetIssue", toolCallId: "tool_call:call-2_fc-2:GetIssue:2" },
    },
  ];
  try {
    let seq = 0;
    for (const { dispatcher, args, target } of calls) {
      const parentToolCallId = dispatcher.toolCallId;
      await ack(++seq, tool({ phase: "start", ...dispatcher, args }));
      await ack(++seq, tool({ phase: "start", ...target, parentToolCallId, args: null }));
      await ack(++seq, tool({ phase: "result", ...target, isError: false, result: null }));
      await ack(++seq, tool({ phase: "result", ...dispatcher, isError: false, result }));
    }

    expect(
      receiver.events.map((event) => [event.stream, event.data.toolCallId, event.data.display]),
    ).toEqual(
      calls.flatMap(({ dispatcher, target }) => [
        ["item", dispatcher.toolCallId, undefined],
        ["tool", dispatcher.toolCallId, undefined],
        ["item", target.toolCallId, false],
        ["tool", target.toolCallId, false],
        ["tool", target.toolCallId, false],
        ["item", target.toolCallId, false],
        ["tool", dispatcher.toolCallId, undefined],
        ["item", dispatcher.toolCallId, undefined],
      ]),
    );
    expect(record.mock.calls.map(([event]) => event.payload)).toMatchObject(
      calls.flatMap(({ dispatcher, target }) => [
        { phase: "start", ...dispatcher },
        { phase: "start", ...target },
        { phase: "result", ...target },
        { phase: "result", ...dispatcher },
      ]),
    );
  } finally {
    owner.mockRestore();
  }
});

it("shows the matched core command outcome on the dispatcher while its worker child stays hidden", async () => {
  let seq = 0;
  for (const [id, exitCode, exitReason, status] of [
    ["openclaw:core:exec", 2, "exit", "failed"],
    [" openclaw:core:exec ", 2, "exit", "failed"],
    ["exec", 2, "exit", "failed"],
    ["openclaw:core:exec", 0, "exit", "completed"],
    ["openclaw:core:exec", 2, "manual-cancel", "completed"],
    ["mcp:tracker:exec", 2, "exit", "completed"],
  ] as const) {
    const dispatcher = { name: "dispatch_action", toolCallId: `call-${seq}` };
    const child = { name: "exec", toolCallId: `child-${seq}` };
    const targetId = id.startsWith("mcp:") ? id : "openclaw:core:exec";
    const args = { id, args: { command: "check draft" } };
    const result = {
      content: [{ type: "text", text: "draft" }],
      details: {
        tool: { id: targetId, name: "exec", source: id.startsWith("mcp:") ? "mcp" : "openclaw" },
        result: { details: { status: "completed", exitCode, exitReason } },
      },
    };
    await ack(++seq, tool({ phase: "start", ...dispatcher, args }));
    await ack(
      ++seq,
      tool({ phase: "start", ...child, parentToolCallId: dispatcher.toolCallId, args: null }),
    );
    await ack(++seq, tool({ phase: "result", ...child, isError: false, result: null }));
    await ack(++seq, tool({ phase: "result", ...dispatcher, isError: false, result }));
    expect(receiver.events.slice(-4).filter((event) => event.data.display !== false)).toMatchObject(
      [
        { stream: "tool", data: { toolCallId: dispatcher.toolCallId, isError: false } },
        { stream: "item", data: { toolCallId: dispatcher.toolCallId, name: "exec", status } },
      ],
    );
  }
});

it("uses the executed command when a flat dispatcher id belongs to the target input", async () => {
  const dispatcher = { name: "dispatch_action", toolCallId: "check" };
  const target = { id: "openclaw:core:exec", name: "exec", source: "openclaw" };
  const args = { id: "draft-report", toolId: target.id, command: "wc -l draft.txt" };
  const result = {
    details: { tool: target, result: { details: { status: "completed", exitCode: 1 } } },
  };
  await ack(1, tool({ phase: "start", ...dispatcher, args }));
  await ack(2, tool({ phase: "result", ...dispatcher, result, isError: false }));
  expect(receiver.events.at(-1)).toMatchObject({
    stream: "item",
    data: {
      toolCallId: "check",
      name: "exec",
      commandBearing: true,
      meta: "wc -l draft.txt",
      status: "failed",
    },
  });
});

it("keeps an approval-pending command blocked on the visible worker dispatcher", async () => {
  const dispatcher = { name: "dispatch_action", toolCallId: "check" };
  const target = { id: "openclaw:core:exec", name: "exec", source: "openclaw" };
  const args = { id: target.id, args: { command: "check report" } };
  const details = { status: "approval-pending", approvalId: "approval-1", approvalSlug: "draft" };
  const result = { details: { tool: target, result: { details } } };
  await ack(1, tool({ phase: "start", ...dispatcher, args }));
  await ack(2, tool({ phase: "result", ...dispatcher, result, isError: false }));
  expect(receiver.events.slice(-2)).toMatchObject([
    { stream: "tool", data: { toolCallId: "check", isError: false } },
    {
      stream: "item",
      data: {
        toolCallId: "check",
        name: "exec",
        status: "blocked",
        approvalId: "approval-1",
        approvalSlug: "draft",
        summary: "Awaiting approval before command can run.",
      },
    },
  ]);
});

it("publishes catalog tool calls that their parent call does not display", async () => {
  const result = { content: [{ type: "text", text: "ok" }] };
  const dispatcher = { name: "dispatch_action", toolCallId: "call" };
  const direct = { name: "wiki_lint", toolCallId: "call-direct" };
  const cell = { name: "exec", toolCallId: "call:2" };
  const hostCall = { name: "wiki_lint", toolCallId: "tool_call:call:2:cell:wiki_lint:1" };
  const cases = [
    { parent: cell, args: { code: "return await wiki_lint({});" }, target: hostCall },
    {
      parent: { name: "dispatch_action", toolCallId: "call-large" },
      args: { truncated: true, preview: "{…" },
      target: { name: "write", toolCallId: "tool_call:call-large:write:2" },
    },
    {
      parent: { name: "dispatch_action", toolCallId: "call-flat" },
      args: { name: "sessions_spawn", id: "req-7", task: "review" },
      target: { name: "sessions_spawn", toolCallId: "tool_call:call-flat:sessions_spawn:3" },
    },
  ];

  let seq = 0;
  await ack(++seq, tool({ phase: "start", ...dispatcher, args: { id: "wiki_lint", args: {} } }));
  await ack(++seq, tool({ phase: "start", ...direct, args: null }));
  await ack(++seq, tool({ phase: "result", ...direct, isError: false, result }));
  for (const { parent, args, target } of cases) {
    const parentToolCallId = parent.toolCallId;
    await ack(++seq, tool({ phase: "start", ...parent, args }));
    await ack(++seq, tool({ phase: "start", ...target, parentToolCallId, args: null }));
    await ack(++seq, tool({ phase: "result", ...target, isError: false, result: null }));
    await ack(++seq, tool({ phase: "result", ...parent, isError: false, result }));
  }
  await ack(seq + 1, tool({ phase: "result", ...dispatcher, isError: false, result }));

  const starts = ({ toolCallId }: { toolCallId: string }) => [
    ["item", toolCallId],
    ["tool", toolCallId],
  ];
  const ends = ({ toolCallId }: { toolCallId: string }) => [
    ["tool", toolCallId],
    ["item", toolCallId],
  ];
  expect(receiver.events.map((event) => [event.stream, event.data.toolCallId])).toEqual(
    [
      starts(dispatcher),
      starts(direct),
      ends(direct),
      cases.flatMap(({ parent, target }) =>
        [starts(parent), starts(target), ends(target), ends(parent)].flat(),
      ),
      ends(dispatcher),
    ].flat(),
  );
  expect(receiver.events.filter((event) => "parentToolCallId" in event.data)).toEqual([]);
  expect(receiver.events.filter((event) => event.data.display === false)).toEqual([]);
});
