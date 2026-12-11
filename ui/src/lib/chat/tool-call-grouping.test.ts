import { describe, expect, it } from "vitest";
import { summarizeToolGroup } from "./tool-call-grouping.ts";

type ToolGroupSummaryInput = Parameters<typeof summarizeToolGroup>[0][number];

describe("summarizeToolGroup", () => {
  const prepared = (
    itemId: string,
    title: string,
    extra: Partial<ToolGroupSummaryInput> = {},
  ): ToolGroupSummaryInput => ({
    itemId,
    title,
    kind: "tool",
    phase: "end",
    status: "completed",
    ...extra,
  });

  it("distinguishes launched subagents from the launcher's other operations", () => {
    const launches = ["story", "puzzle", "cafe"].map((id) =>
      prepared(`tool:${id}`, "Sub-agent", { name: "sessions_spawn", toolCallId: id }),
    );
    expect(
      summarizeToolGroup([prepared("search", "Find notes", { name: "custom_tool" }), ...launches]),
    ).toBe("Launched subagents +1");
    expect(summarizeToolGroup(launches.slice(0, 1))).toBe("Launched subagents");
    // A launch that opened a session in its own right is not a subagent.
    expect(summarizeToolGroup(launches, { ownSessionLaunches: new Set(["story"]) })).toBe(
      "Launched subagents +1",
    );
    // A refused launch started no subagent.
    const refused = prepared("tool:refused", "Sub-agent", {
      name: "sessions_spawn",
      toolCallId: "refused",
      status: "failed",
    });
    expect(summarizeToolGroup([...launches, refused])).toBe("Launched subagents +1");
  });

  it("replaces running state with the same operation's outcome without counting suppressed siblings", () => {
    expect(
      summarizeToolGroup([
        prepared("tool:call", "Inspect", { toolCallId: "call", status: "running", phase: "start" }),
        prepared("tool:call", "Inspect", { toolCallId: "call", status: "failed" }),
        prepared("command:call", "Command", { toolCallId: "call", suppressChannelProgress: true }),
      ]),
    ).toBe("1 action");
    const read = prepared("tool:shared", "Read", { name: "read", toolCallId: "shared" });
    const command = prepared("tool:shared", "Command", { name: "exec", toolCallId: "shared" });
    expect(
      summarizeToolGroup([read, command], {
        activityKeys: new Map([
          [read, "run-a:shared"],
          [command, "run-b:shared"],
        ]),
      }),
    ).toBe("2 actions");
  });

  it("retains blocked and unknown outcomes without inventing a dominant action", () => {
    expect(
      summarizeToolGroup([
        prepared("quiet", "Wait", { hideFromChannelProgress: true }),
        prepared("failure", "Check process", { status: "failed" }),
        prepared("approval", "Write report", { name: "write", status: "blocked" }),
        prepared("executed", "Run build", { name: "exec" }),
        prepared("steering", "Read context", { status: "skipped" }),
        prepared("unknown", "Outcome unknown", { status: undefined }),
        prepared("unpaired", "Run build", { status: undefined, unpairedCall: true }),
      ]),
    ).toBe("6 actions · Blocked · Outcome unknown");
  });

  it("names a recorded command execution independently of success", () => {
    const command = prepared("command", "Exec", { name: "exec", status: "failed" });
    expect(summarizeToolGroup([command])).toBe("Commands");
    expect(summarizeToolGroup([{ ...command, status: "running" }])).toBe("Running commands");
    const executedCommands = new Set(["command"]);
    expect(summarizeToolGroup([command], { executedCommands })).toBe("Ran commands");
    expect(summarizeToolGroup([{ ...command, status: "skipped" }], { executedCommands })).toContain(
      "Commands",
    );
  });

  it("does not choose a winning result among independent changes", () => {
    const items = [
      prepared("change", "Write file", { name: "write" }),
      prepared("send", "Send to chat", { name: "sessions_send" }),
      prepared("save", "Save knowledge", { name: "knowledge_save_page" }),
    ];
    const options = {
      actions: new Map<string, "messages" | "memory">([
        ["send", "messages"],
        ["save", "memory"],
      ]),
    };
    expect(summarizeToolGroup(items, options)).toBe("3 actions");
    expect(summarizeToolGroup(items.toReversed(), options)).toBe("3 actions");
    expect(
      summarizeToolGroup([...items, prepared("read", "Read file", { name: "read" })], options),
    ).toBe("4 actions");
  });

  it("names a confirmed result without hiding accompanying actions", () => {
    const reads = Array.from({ length: 12 }, (_, index) =>
      prepared(`read:${index}`, "Read file", { name: "read" }),
    );
    const send = prepared("send", "Send to chat", { name: "sessions_send" });
    const options = { actions: new Map([["send", "messages" as const]]) };
    expect(summarizeToolGroup([...reads, send], options)).toBe("Sent messages +12");
    expect(summarizeToolGroup([send, ...reads], options)).toBe("Sent messages +12");
    expect(summarizeToolGroup([...reads, { ...send, status: "failed" }], options)).toBe(
      "13 actions",
    );
  });

  it("keeps a recorded interruption beside completed work", () => {
    expect(
      summarizeToolGroup(
        [
          prepared("change", "Write file", { name: "write" }),
          prepared("send", "Send to chat", { name: "sessions_send" }),
          prepared("command", "Exec", { name: "exec", status: undefined, unpairedCall: true }),
        ],
        {
          actions: new Map([["send", "messages"]]),
          interruptedCalls: new Set(["command"]),
        },
      ),
    ).toBe("3 actions · Interrupted actions");
  });

  it("counts an accompanying script without treating it as a specific action", () => {
    const items = [
      prepared("chats", "List chats", { name: "sessions_list" }),
      prepared("exec", "Exec", { name: "exec" }),
    ];
    expect(summarizeToolGroup(items, { actions: new Map([["exec", "script"]]) })).toBe(
      "Checked chats +1",
    );
    expect(summarizeToolGroup(items)).toBe("2 actions");
  });

  it.each([
    ["completed", "completed", "Changed files", "Read and changed files"],
    ["completed", "running", "Changing files", "Changing files +1"],
    ["failed", "failed", "File changes", "3 actions"],
    [undefined, undefined, "File changes · Outcome unknown", "3 actions · Outcome unknown"],
  ] as const)(
    "combines edit and write work without losing its state (%s, %s)",
    (editStatus, writeStatus, expected, withRead) => {
      const actions = [
        prepared("edit", "Edit", { name: "edit", status: editStatus }),
        prepared("write", "Write", { name: "write", status: writeStatus }),
      ];
      expect(summarizeToolGroup(actions)).toBe(expected);
      expect(summarizeToolGroup([prepared("read", "Read", { name: "read" }), ...actions])).toBe(
        withRead,
      );
    },
  );

  it("has no activity label when all prepared work is quiet", () => {
    expect(summarizeToolGroup([])).toBe(
      summarizeToolGroup([prepared("quiet", "Wait", { hideFromChannelProgress: true })]),
    );
    expect(summarizeToolGroup([])).toBe("");
  });

  it("summarizes related work across tools without listing their implementation names", () => {
    const actions = (names: string[]) =>
      names.map((name, index) => prepared(String(index), name, { name }));
    expect(
      summarizeToolGroup(
        actions([
          "exec",
          "read",
          "edit",
          "skills_search",
          "skills_read",
          "get_goal",
          "knowledge_grep",
          "knowledge_record",
          "create_goal",
        ]),
      ),
    ).toBe("Read and changed files +6");
    const memory = actions([
      "sessions_send",
      "knowledge_remember",
      "knowledge_record",
      "knowledge_edit_body",
    ]);
    expect(
      summarizeToolGroup(
        [...memory, prepared("wait", "Wait", { name: "wait", status: "failed" })],
        {
          actions: new Map([
            [memory[0]!.itemId, "messages"],
            [memory[1]!.itemId, "memory"],
            [memory[3]!.itemId, "memory"],
          ]),
        },
      ),
    ).toBe("5 actions");
    expect(
      summarizeToolGroup([
        prepared("read", "Memory Get", { name: "memory_get" }),
        prepared("edit", "Edit body", { name: "knowledge_edit_body", status: "failed" }),
      ]),
    ).toBe("Read memory");
  });

  it("counts unknown tools without claiming what they did", () => {
    const actions = Array.from({ length: 20 }, (_, index) =>
      prepared(String(index), `Integration action ${index}`, {
        name: `new_plugin_action_${index}`,
      }),
    );
    expect(summarizeToolGroup(actions.slice(0, 2))).toBe("2 actions");
    expect(summarizeToolGroup(actions)).toBe("20 actions");
    expect(summarizeToolGroup([{ ...actions[0]!, status: "running" }])).toBe("1 action");
    expect(summarizeToolGroup([{ ...actions[0]!, status: "failed" }])).toBe("1 action");
  });

  it.each([
    ["skills_search", "completed", "Searched", "2 actions"],
    ["skills_search", "running", "Searching", "2 actions"],
    ["skills_search", "failed", "Searches", "2 actions"],
    ["memory_get", "completed", "Read memory", "2 actions"],
    ["knowledge_edit_body", "completed", "Memory operations", "2 actions"],
  ] as const)(
    "keeps %s (%s) meaningful alone and beside file work",
    (name, status, alone, withRead) => {
      const action = prepared("support", name, { name, status });
      expect(summarizeToolGroup([action])).toBe(alone);
      expect(summarizeToolGroup([prepared("read", "Read", { name: "read" }), action])).toBe(
        withRead,
      );
    },
  );

  it("labels background delivery failures in singular and plural", () => {
    const first = prepared("delivery:1", "Couldn’t deliver subagent result", {
      kind: "subagent-delivery",
      status: "failed",
    });
    const second = prepared("delivery:2", "Couldn’t deliver subagent result", {
      kind: "subagent-delivery",
      status: "failed",
    });
    expect(summarizeToolGroup([first])).toBe("Couldn’t deliver subagent result");
    expect(summarizeToolGroup([first, second])).toBe("Couldn’t deliver subagent results");
  });
});
