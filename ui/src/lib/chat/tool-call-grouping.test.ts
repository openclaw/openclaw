import { describe, expect, it } from "vitest";
import { summarizeOperations } from "../../pages/chat/components/chat-activity-summary.ts";
import type { ToolCard } from "./chat-types.ts";
import { summarizeToolGroup as summarize } from "./tool-call-grouping.ts";

function summarizeToolGroup(
  items: Parameters<typeof summarize>[0],
  options: Parameters<typeof summarize>[1] = {},
) {
  const summary = summarize(items, { ...options, describe: summarizeOperations });
  return [summary.label, ...summary.outcomes].filter(Boolean).join(" · ");
}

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

  it("counts completed subagent launches but does not turn a refused launch into a worker", () => {
    const start = prepared("one", "Sub-agent", { name: "sessions_spawn" });
    expect(
      summarizeToolGroup([
        start,
        { ...start, itemId: "two" },
        { ...start, itemId: "refused", status: "failed" },
      ]),
    ).toBe("Launched 2 agents");
  });

  it("replaces running state with the same operation's outcome without counting suppressed siblings", () => {
    expect(
      summarizeToolGroup([
        prepared("tool:call", "Inspect", { toolCallId: "call", status: "running", phase: "start" }),
        prepared("tool:call", "Inspect", { toolCallId: "call", status: "failed" }),
        prepared("command:call", "Command", { toolCallId: "call", suppressChannelProgress: true }),
      ]),
    ).toBe("Tool calls");
    const read = prepared("tool:shared", "Read", { name: "read", toolCallId: "shared" });
    const command = prepared("tool:shared", "Command", { name: "exec", toolCallId: "shared" });
    expect(
      summarizeToolGroup([read, command], {
        activityKeys: new Map([
          [read, "run-a:shared"],
          [command, "run-b:shared"],
        ]),
      }),
    ).toBe("Read files, ran commands");
  });

  it("keeps approval and unknown outcomes but leaves failed and skipped steps to their rows", () => {
    expect(
      summarizeToolGroup([
        prepared("quiet", "Wait", { hideFromChannelProgress: true }),
        prepared("failure", "Check process", { status: "failed" }),
        prepared("approval", "Write report", { status: "blocked" }),
        prepared("steering", "Read context", { status: "skipped" }),
        prepared("unknown", "Outcome unknown", { status: undefined }),
        prepared("unpaired", "Run build", { status: undefined, unpairedCall: true }),
      ]),
    ).toBe("Tool calls · Blocked · Outcome unknown");
  });

  it("names a recorded command execution independently of success", () => {
    const command = prepared("command", "Exec", { name: "exec", status: "failed" });
    expect(summarizeToolGroup([command])).toBe("Commands");
    expect(summarizeToolGroup([{ ...command, status: "running" }])).toBe("Running commands");
    const card = { id: "command", name: "exec", exitCode: 1 };
    expect(summarizeToolGroup([command], { cards: new Map([[command, card]]) })).toBe(
      "Ran commands",
    );
    const missing = { ...card, args: { command: "pnpm test" }, exitCode: 127 };
    expect(summarizeToolGroup([command], { cards: new Map([[command, missing]]) })).toBe(
      "Ran commands",
    );
    const skipped = { ...command, status: "skipped" as const };
    expect(summarizeToolGroup([skipped], { cards: new Map([[skipped, card]]) })).toBe("Commands");
  });

  it.each([
    ["completed", "completed", "Updated files"],
    ["completed", "running", "Changing files"],
    ["failed", "failed", "File changes"],
    [undefined, undefined, "File changes · Outcome unknown"],
  ] as const)(
    "keeps the phase of mixed file operations (%s, %s)",
    (editStatus, writeStatus, expected) => {
      const actions = [
        prepared("read", "Read", { name: "read" }),
        prepared("edit", "Edit", { name: "edit", status: editStatus }),
        prepared("write", "Write", { name: "write", status: writeStatus }),
      ];
      expect(summarizeToolGroup(actions)).toBe(expected);
      expect(summarizeToolGroup(actions.toReversed())).toBe(expected);
    },
  );

  it("keeps a recorded interruption beside completed work and drops quiet activity", () => {
    expect(summarizeToolGroup([prepared("read", "Read", { hideFromChannelProgress: true })])).toBe(
      "",
    );
    expect(
      summarizeToolGroup(
        [
          prepared("write", "Write", { name: "write" }),
          prepared("command", "Exec", { name: "exec", status: undefined, unpairedCall: true }),
        ],
        { interruptedCalls: new Set(["command"]) },
      ),
    ).toBe("Updated files · Interrupted actions");
  });

  it("keeps unknown-tool summaries bounded as new tools appear and preserves their phase", () => {
    const actions = Array.from({ length: 20 }, (_, index) =>
      prepared(String(index), `Integration action ${index}`, {
        name: `new_plugin_action_${index}`,
      }),
    );
    expect(summarizeToolGroup(actions.slice(0, 2))).toBe("Used tools");
    expect(summarizeToolGroup(actions)).toBe("Used tools");
    expect(summarizeToolGroup([{ ...actions[0]!, status: "running" }])).toBe("Using tools");
    expect(summarizeToolGroup([{ ...actions[0]!, status: "failed" }])).toBe("Tool calls");
  });

  it("distinguishes file exploration and test runs from supporting code", () => {
    const group = (...cards: Omit<ToolCard, "id">[]) => {
      const items = cards.map(({ name }, index) => prepared(String(index), name, { name }));
      return summarizeToolGroup(items, {
        cards: new Map(items.map((item, i) => [item, { id: item.itemId, ...cards[i]! }])),
      });
    };
    const read = { name: "read" };
    const write = { name: "write" };
    const test = { name: "exec", args: { command: "pnpm test release.test.ts" } };
    const script = { name: "exec", args: { code: "return null" } };
    expect(group(read, { name: "ls" }, { name: "grep" })).toBe("Explored files");
    expect(group(read, write, test)).toBe("Updated files, ran test commands");
    for (const command of [
      "echo pnpm test",
      "cargo test --no-run",
      "pytest --collect-only",
      "vitest list",
    ]) {
      expect(group({ name: "exec", args: { command } })).toBe("Ran commands");
    }
    const request = (action: string) => ({
      name: "openclaw",
      args: { action },
      details: { needsApproval: true },
    });
    expect(group(request("config_set"), request("create_agent"))).toBe("Requested changes");
    expect(group(script, { name: "workboard_create" }, read)).toBe("Created workboard card");
    expect(group({ name: "get_goal" }, { name: "update_goal", args: { status: "complete" } })).toBe(
      "Marked goal complete",
    );
    expect(
      group(
        { name: "skills_search" },
        { name: "crabbox", args: { action: "profiles" } },
        { name: "crabbox", args: { action: "create" }, details: { reused: true } },
        script,
      ),
    ).toBe("Reused Crabbox");
    expect(
      group(
        { name: "memory_get" },
        { name: "knowledge_remember", details: { receipt: { state: "published" } } },
      ),
    ).toBe("Updated memory");
    expect(group(script, { name: "memory_forget", details: { action: "candidates" } })).toBe(
      "Searched saved memories",
    );
    expect(group(script, { name: "memory_forget", details: { action: "deleted" } })).toBe(
      "Forgot memory",
    );
    expect(group(script, { name: "memory_store", details: { action: "already_present" } })).toBe(
      "Memory already saved",
    );
    expect(group(...Array.from({ length: 25 }, () => ({ name: "sessions_list" })))).toBe(
      "Listed chats",
    );
  });

  it("keeps a skipped fetch out of completed web searches", () => {
    const search = prepared("search", "Search", { name: "web_search" });
    const fetch = prepared("fetch", "Fetch", { name: "web_fetch", status: "skipped" });
    expect(summarizeToolGroup([search, fetch])).toBe("Searched the web");
  });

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
