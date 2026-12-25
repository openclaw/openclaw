import { describe, expect, it } from "vitest";
import { summarizeOperations } from "../../pages/chat/components/chat-activity-summary.ts";
import type { ToolCard } from "./chat-types.ts";
import { summarizeToolGroup as summarize } from "./tool-call-grouping.ts";

function summarizeToolGroup(
  items: Parameters<typeof summarize>[0],
  options: Omit<Parameters<typeof summarize>[1], "describe"> = {},
) {
  const summary = summarize(items, { ...options, describe: summarizeOperations });
  return [summary.label, summary.issue].filter(Boolean).join(" · ");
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
    ).toBe("Tool calls · failed");
    const write = prepared("tool:shared", "Write", { name: "write", toolCallId: "shared" });
    const command = prepared("tool:shared", "Command", {
      name: "exec",
      toolCallId: "shared",
      status: "failed",
    });
    expect(
      summarizeToolGroup([write, command], {
        cards: new Map([[command, { id: "shared", name: "exec", args: { command: "git push" } }]]),
        activityKeys: new Map([
          [write, "run-a:shared"],
          [command, "run-b:shared"],
        ]),
      }),
    ).toBe("Updated files · git push failed");
  });

  it("keeps the blocking outcome visible ahead of missing results and skipped calls", () => {
    expect(
      summarizeToolGroup([
        prepared("quiet", "Wait", { hideFromChannelProgress: true }),
        prepared("failure", "Check process", { status: "failed" }),
        prepared("approval", "Write report", { status: "blocked" }),
        prepared("steering", "Read context", { status: "skipped" }),
        prepared("unknown", "Outcome unknown", { status: undefined }),
        prepared("unpaired", "Run build", { status: undefined, unpairedCall: true }),
      ]),
    ).toBe("Tool calls · Has blocked activity");
  });

  it("describes recorded blocked activity without counting attempts or negating successful work", () => {
    const read = prepared("read", "Read", { name: "read" });
    const blockedWrite = (id: string) =>
      prepared(id, "Write", { name: "write", status: "blocked" });
    const first = blockedWrite("first");

    expect(summarizeToolGroup([read])).toBe("Read files");
    expect(summarizeToolGroup([first])).toBe("File changes · Has blocked activity");
    expect(summarizeToolGroup([first, blockedWrite("second")])).toBe(
      "File changes · Has blocked activity",
    );
    expect(summarizeToolGroup([read, first])).toBe("File changes · Has blocked activity");
  });

  it("distinguishes failed commands from active or skipped commands", () => {
    const command = prepared("command", "Exec", { name: "exec", status: "failed" });
    expect(summarizeToolGroup([command])).toBe("Command failed");
    expect(summarizeToolGroup([{ ...command, status: "running" }])).toBe("Running commands");
    const missing = { id: "command", name: "exec", args: { command: "git push" }, exitCode: 127 };
    expect(summarizeToolGroup([command], { cards: new Map([[command, missing]]) })).toBe(
      "git push failed",
    );
    const skipped = { ...command, status: "skipped" as const };
    expect(summarizeToolGroup([skipped], { cards: new Map([[skipped, missing]]) })).toBe(
      "Commands",
    );
  });

  it.each([
    ["completed", "completed", "Updated files"],
    ["completed", "running", "Changing files"],
    ["failed", "failed", "File changes failed"],
    ["failed", "completed", "Some file changes failed"],
    ["skipped", "skipped", "Read files"],
    [undefined, undefined, "File changes · Unconfirmed"],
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
    const command = prepared("command", "Exec", {
      name: "exec",
      status: undefined,
      unpairedCall: true,
    });
    const write = prepared("write", "Write", { name: "write" });
    const test = prepared("test", "Test", { name: "exec", status: "failed" });
    const options = {
      cards: new Map([
        [command, { id: "command", name: "exec" }],
        [test, { id: "test", name: "exec", args: { command: "pnpm test" } }],
      ]),
      interrupted: (card: ToolCard) => card.id === "command",
    };
    expect(summarizeToolGroup([write, command], options)).toBe(
      "Updated files · Interrupted actions",
    );
    expect(summarizeToolGroup([write, test, command], options)).toBe(
      "Updated files · Interrupted actions",
    );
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
    expect(summarizeToolGroup([{ ...actions[0]!, status: "failed" }])).toBe("Tool calls · failed");
  });

  function group(...cards: Omit<ToolCard, "id">[]) {
    const items = cards.map(
      ({ name, activity }, index) => activity ?? prepared(String(index), name, { name }),
    );
    return summarizeToolGroup(items, {
      cards: new Map(items.map((item, i) => [item, { id: item.itemId, ...cards[i]! }])),
    });
  }

  it.each([
    ["read", {}, "File reads failed"],
    ["grep", {}, "File searches failed"],
    ["sessions_spawn", { visible: true }, "Couldn't open child chat"],
  ] as const)("keeps a failed %s visible beside a successful write", (name, args, expected) => {
    const failed = { name, args, activity: prepared("failed", name, { name, status: "failed" }) };
    expect(group({ name: "write" }, failed)).toContain(expected);
  });

  it("distinguishes failed file work from pending publication", () => {
    const fail = (id: string, name: string) => ({
      name,
      activity: prepared(id, name, { name, status: "failed" }),
    });
    expect(group(fail("a", "read"), fail("b", "read"), fail("c", "write"))).toBe(
      "File operations failed",
    );
    expect(
      group(
        { name: "knowledge_save_page", details: { state: "accepted" } },
        { ...fail("search", "web_search"), args: { query: "release notes" } },
      ),
    ).toBe("Web search failed · Knowledge update pending");
  });

  it("keeps a blocked operation visible across tool families in either order", () => {
    const command = {
      name: "exec",
      args: { command: "pnpm test" },
      activity: prepared("test", "Exec", { name: "exec", status: "failed" }),
    };
    const blocked = {
      name: "automations",
      args: { action: "add" },
      activity: prepared("job", "Automations", { name: "automations", status: "blocked" }),
    };
    expect(group(command, blocked)).toBe("Create automation · Has blocked activity");
    expect(group(blocked, command)).toBe("Create automation · Has blocked activity");
  });

  it("groups chats with a recorded subagent list, including a normalized action", () => {
    const chats = { name: "sessions_list" };
    expect(group(chats, { name: "subagents" })).toBe("Listed chats");
    expect(group(chats, { name: "subagents", args: { action: " list " } })).toBe(
      "Checked chats and subagents",
    );
  });

  it("keeps verification attempts in the details, including a retry with corrected arguments", () => {
    const test = { name: "exec", args: { command: "pnpm -C ui exec vitest sidebar" } };
    const failed = {
      ...test,
      activity: prepared("first", "Exec", { name: "exec", status: "failed" }),
      exitCode: 1,
    };
    const retry = {
      name: "exec",
      args: { command: "pnpm --filter @app/ui run test -- sidebar.test.ts" },
    };
    expect(group(failed, retry)).toBe("Ran tests");
    const filtered = { ...failed, args: { command: "pnpm --filter=@app/ui run test" } };
    expect(group(filtered, retry)).toBe("Ran tests");
    const glob = { ...failed, args: { command: "pnpm exec vitest run src/*.test.ts" } };
    expect(group(glob, retry)).toBe("Ran tests");
    const quoted = { ...failed, args: { command: 'pnpm -C "my [test] project" run test' } };
    expect(group(quoted, retry)).toBe("Ran tests");
    for (const command of [
      "pnpm -C packages/* test",
      "pnpm -C {ui,api} test",
      'pnpm -C "my project test',
    ]) {
      expect(group({ ...failed, args: { command } }, retry)).toBe("pnpm failed");
    }
    const deploy = { ...failed, args: { command: 'pnpm -C "my test project" run deploy' } };
    expect(group(deploy, retry)).toBe("pnpm failed");
    expect(group({ ...failed, activity: { ...failed.activity, status: "blocked" } }, retry)).toBe(
      "Test run · Has blocked activity",
    );
    expect(group(retry, failed)).toBe("Ran tests");
    expect(group(failed, { name: "write" }, retry)).toBe("Updated files");
    expect(group(failed, { name: "exec", args: { command: "pnpm lint" } })).toBe(
      "Ran project checks",
    );
    const push = {
      name: "exec",
      args: { command: "git push" },
      activity: prepared("push", "Exec", { name: "exec", status: "failed" }),
    };
    expect(group(failed, push)).toBe("git push failed");
    expect(group(push, retry)).toBe("git push failed");
    const unknown = prepared("unknown", "Exec", { name: "exec", status: undefined });
    expect(group({ ...test, activity: unknown })).toBe("Test run");
    const fetch = { name: "exec", args: { command: "git fetch" }, activity: unknown };
    expect(group(push, fetch)).toBe("git push failed · git fetch unconfirmed");
    expect(group(fetch, push)).toBe(group(push, fetch));
    expect(group({ ...failed, args: { command: "pnpm test && git push" } })).toBe("Command failed");
  });

  it("names only supported command prefixes and keeps confirmed file changes visible", () => {
    const read = { name: "read" };
    const write = { name: "write" };
    const test = { name: "exec", args: { command: "pnpm test release.test.ts" } };
    expect(group(read, { name: "ls" }, { name: "grep" })).toBe("Explored files");
    expect(group(read, { name: "exec", args: { command: "find build -type f -delete" } })).toBe(
      "Ran find",
    );
    expect(group(read, write, test)).toBe("Updated files");
    expect(
      group(
        { name: "exec", args: { command: "git status --short" } },
        { name: "exec", args: { command: "git diff --stat" } },
      ),
    ).toBe("Checked Git changes");
    expect(
      group(
        { name: "write", args: { path: "release.md" } },
        { name: "knowledge_save_page", details: { state: "published" } },
        { name: "sessions_send", args: { label: "Design" }, details: { status: "ok" } },
      ),
    ).toBe("Updated files and Knowledge");
    expect(group({ name: "exec", args: { command: "echo pnpm test" } })).toBe("Ran echo");
    expect(
      group(
        { name: "exec", args: { command: "rg --version" } },
        { name: "exec", args: { command: "grep --version" } },
      ),
    ).toBe("2 commands");
    expect(group({ name: "exec", args: { command: "custom --flag 42 && pnpm test" } })).toBe(
      "1 command",
    );
  });

  it("counts attempts without assuming that different calls addressed different people", () => {
    const send = { name: "sessions_send", args: { label: "QA" } };
    expect(
      group(
        { name: "sessions_send", args: { label: "Design" }, details: { status: "queued" } },
        { ...send, details: { status: "error", targetDisposition: "not_accepted" } },
      ),
    ).toBe("1 failed · 1 queued");
    expect(
      group(
        {
          ...send,
          activity: prepared("receipt", "Send", { name: "sessions_send", status: undefined }),
          details: { status: "ok" },
        },
        { name: "sessions_send", args: { label: "Design" }, details: { status: "ok" } },
      ),
    ).toBe("Sent 2 messages");
    expect(
      group(
        {
          ...send,
          activity: prepared("unpaired", "Send", {
            name: "sessions_send",
            status: undefined,
            unpairedCall: true,
          }),
        },
        { name: "sessions_send", args: { label: "Design" }, details: { status: "ok" } },
      ),
    ).toBe("Sent message");
    const failure = {
      ...send,
      details: { status: "error", targetDisposition: "not_accepted" },
      activity: prepared("failed", "Send", { name: "sessions_send", status: "failed" }),
    };
    const retry = { ...send, details: { status: "ok" } };
    const delivered = { details: { status: "sent" } };
    expect(
      group(
        { name: "conversations_send", ...delivered },
        { name: "conversations_turn", ...delivered, isError: true },
      ),
    ).toBe("2 sent · Reply unavailable");
    expect(group(failure, retry)).toBe("1 sent · 1 failed");
    expect(
      group(
        { name: "read" },
        { ...retry, args: { sessionKey: "agent:worker:main", label: "Stale" } },
      ),
    ).toBe("Sent message");
    const rejected = {
      name: "message",
      args: { action: "send" },
      details: { messageDelivery: { status: "failed" } },
    };
    expect(group(retry, rejected)).toBe("1 sent · 1 failed");
    expect(group(rejected, retry)).toBe(group(retry, rejected));
    expect(group(rejected, rejected)).toBe("2 messages failed");
    expect(group(failure, retry, rejected)).toBe("1 sent · 2 failed");
    const channel = { ...rejected, details: { messageDelivery: { status: "settled" } } };
    const disconnected = {
      name: "message",
      args: { action: "send" },
      activity: prepared("attempt", "Send", { name: "message", status: "failed" }),
    };
    expect(group(disconnected, channel)).toBe("1 sent · 1 unconfirmed");
    const telegram = { ...channel, details: { ok: true, messageId: "123", chatId: "456" } };
    expect(group(telegram, failure)).toBe("1 sent · 1 failed");
    expect(
      group({ ...telegram, args: { action: "edit" }, details: { ok: true, hasMessageId: true } }),
    ).toBe("Edited message");
    const result = { messageId: "1700000000.000100", channelId: "C123" };
    for (const details of [
      { ok: true, result },
      { message: { id: "msg-1" } },
      { messageId: "msg-1" },
      { hasMessageId: true },
    ]) {
      expect(group({ ...channel, details }, failure)).toBe(group(telegram, failure));
    }
    expect(
      group({ ...channel, details: { ok: true, result: { ...result, ok: false } } }, failure),
    ).toBe("1 failed · 1 unconfirmed");
    expect(
      group(
        { ...telegram, details: { ok: true, messageId: "123", payload: { changed: false } } },
        failure,
      ),
    ).toBe("1 failed · 1 unconfirmed");
    expect(group({ ...telegram, details: { ok: true, messageId: "unknown" } }, failure)).toBe(
      "1 failed · 1 unconfirmed",
    );
    expect(
      group(
        channel,
        retry,
        { name: "sessions_send", args: { label: "Ops" }, details: { status: "queued" } },
        rejected,
      ),
    ).toBe("2 sent · 1 failed · 1 queued");
    expect(
      group(
        failure,
        { ...retry, args: { label: "Ops" } },
        { ...send, args: { label: "Design" }, details: { status: "queued" } },
      ),
    ).toBe("1 sent · 1 failed · 1 queued");
    expect(
      group(failure, retry, {
        name: "exec",
        args: { command: "pnpm test" },
        activity: prepared("test", "Test", { name: "exec", status: "failed" }),
      }),
    ).toBe("1 sent · 1 failed");
  });

  it("keeps confirmed actions ahead of supporting lookups, without promoting requests", () => {
    const script = { name: "exec", args: { code: "return null" } };
    const request = (action: string) => ({
      name: "openclaw",
      args: { action },
      details: { needsApproval: true },
    });
    expect(group(request("config_set"), request("create_agent"))).toBe("Requested changes");
    expect(
      group(
        { name: "automations", args: { action: "add" } },
        { name: "automations", args: { action: "list" } },
      ),
    ).toBe("Created automation");
    const created = { name: "workboard_create" };
    expect(group(script, created, { name: "workboard_read" })).toBe("Created workboard card");
    const message = { name: "message", args: { action: "send" } };
    const sent = {
      ...message,
      details: { messageDelivery: { status: "settled", partialDelivery: false } },
    };
    expect(group(sent, { name: "sessions_list" })).toBe("Sent message");
    expect(group({ name: "message", details: sent.details }, { name: "sessions_list" })).toBe(
      "Listed chats",
    );
    expect(
      group({
        ...sent,
        activity: prepared("unverified", "Message", { name: "message", status: undefined }),
        toolOutput: { source: "execution", modelInput: "unverified", outcome: "unknown" },
      }),
    ).toBe("Send message · Unconfirmed");
    expect(group(created, sent)).toBe("Created workboard card");
    expect(
      group({
        name: "message",
        args: { action: "poll" },
        details: { deliveryStatus: "partial_failed", sentBeforeError: true },
        activity: prepared("poll", "Poll", { name: "message", status: "failed" }),
      }),
    ).toBe("Message partially delivered");
    expect(
      group({
        name: "message",
        args: { action: "upload-file" },
        details: {
          ok: true,
          sentBeforeError: true,
          messageDelivery: { status: "settled", partialDelivery: true },
        },
      }),
    ).toBe("Message partially delivered");
    expect(
      group(
        { name: "read" },
        {
          ...message,
          details: { messageDelivery: { status: "settled", partialDelivery: true } },
          activity: prepared("send", "send", { name: "message", status: "failed" }),
        },
      ),
    ).toBe("Message partially delivered");
    expect(group(created, { ...message, details: { status: "suppressed" } })).toBe(
      "Created workboard card · Message not sent",
    );
    expect(group(script, { ...message, details: { status: "delivery_queued" } })).toBe(
      "Message queued",
    );
    const held = {
      ...message,
      details: { status: "review_pending", delivered: false, reviewId: "review" },
    };
    const reply = { ...held, args: { action: "reply" } };
    const blocked = { ...message, details: { status: "blocked" } };
    expect(group(script, held)).toBe("Message held for review");
    expect(group(sent, held, reply)).toBe("1 sent · 2 held for review");
    expect(group(held, blocked, message)).toBe("1 failed · 1 unconfirmed · 1 held for review");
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

  it("keeps confirmed subagent stops in the summary", () => {
    const stop = (killed: boolean, status?: "failed" | "running" | "blocked") => ({
      name: "subagents",
      args: { action: "cancel", runId: "run" },
      details: { found: true, killed, targetState: { task: { status: "cancelled" } } },
      ...(status ? { activity: prepared(status, "Subagents", { name: "subagents", status }) } : {}),
    });
    const abort = {
      name: "sessions",
      args: { action: "stop", sessionKey: "agent:main:subagent:helper" },
      details: { ok: true, status: "aborted", abortedRunId: "run" },
    };
    expect(group(stop(true))).toBe("Stopped an agent");
    expect(group(stop(true), abort, { name: "sessions_list" })).toBe("Stopped 2 agents");
    expect(group(stop(true), stop(false))).toBe("Stopped an agent");
    expect(group(stop(false))).toBe("Stop subagent");
    expect(group(stop(true), stop(false, "failed"))).toBe("Stop subagent · failed");
    expect(group(stop(false, "running"))).toBe("Stopping an agent");
    expect(group(stop(false, "blocked"))).toBe("Stop subagent · Has blocked activity");
    expect(group({ name: "write" }, stop(true))).toBe("Updated files");
  });

  const unconfirmedTarget = {
    ok: false,
    sentBeforeError: true,
    result: {
      deliveryStatus: "suppressed",
      suppressionReason: "adapter_returned_no_identity",
      sentBeforeError: true,
    },
  };
  const deliveredTarget = { ok: true, result: { deliveryStatus: "sent" } };
  it.each([
    [{ status: "settled", partialDelivery: true }, "Delivery unconfirmed", [unconfirmedTarget]],
    [
      { status: "settled", partialDelivery: true },
      "Broadcast partially delivered",
      [unconfirmedTarget, deliveredTarget],
    ],
    [{ status: "failed" }, "Broadcast failed"],
    [{ status: "settled", partialDelivery: true }, "Broadcast partially delivered"],
    [{ status: "settled", partialDelivery: false }, "Broadcast message"],
  ] as const)(
    "summarizes a broadcast from its delivery receipt (%j)",
    (messageDelivery, expected, results?: readonly unknown[]) => {
      expect(
        group(
          { name: "read" },
          {
            name: "message",
            args: { action: "broadcast" },
            details: { messageDelivery, results },
            activity: prepared("broadcast", "Message", { name: "message", status: undefined }),
          },
        ),
      ).toBe(expected);
    },
  );

  const heldTarget = { ok: true, payload: { status: "review_pending", delivered: false } };
  const queuedTarget = { ok: true, payload: { status: "delivery_queued", delivered: false } };
  it.each([
    [[heldTarget], "1 held for review"],
    [[queuedTarget, queuedTarget], "2 queued"],
    [[queuedTarget, heldTarget], "1 held for review · 1 queued"],
    [[{ ok: false, error: "Rejected" }, heldTarget], "1 failed · 1 held for review"],
    [[{ ok: true, payload: {} }, queuedTarget], "1 unconfirmed · 1 queued"],
  ] as const)("keeps pending broadcast targets distinct (%j)", (results, expected) => {
    const broadcast = { name: "message", args: { action: "broadcast" }, details: { results } };
    expect(group(broadcast)).toBe(expected);
    expect(group({ name: "message", details: { results } }, { name: "read" })).toBe(expected);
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
    const second = { ...first, itemId: "delivery:2" };
    expect(summarizeToolGroup([first])).toBe("Couldn’t deliver subagent result");
    expect(summarizeToolGroup([first, second])).toBe("Couldn’t deliver subagent results");
    expect(
      group(
        {
          name: "exec",
          args: { command: "pnpm test" },
          activity: prepared("test", "Test", { name: "exec", status: "failed" }),
        },
        { name: "subagent", activity: first },
      ),
    ).toBe("Couldn’t deliver subagent result");
  });
});
